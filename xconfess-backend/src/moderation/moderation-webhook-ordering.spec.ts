/**
 * Moderation webhook: out-of-order (stale) events, monotonic status
 * transitions, timestamp tolerance boundaries and replay of ignored events
 * (Issue #2536).
 *
 * Unlike the other webhook specs, the confession here is stateful: what one
 * delivery saves is what the next delivery reads, so ordering rules are
 * exercised against the status an earlier event actually left behind.
 */
import { Logger, UnauthorizedException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as crypto from 'crypto';
import { ModerationStatus } from './ai-moderation.service';
import { ModerationWebhookController } from './moderation-webhook.controller';
import { AuditActionType } from '../audit-log/audit-log.entity';
import { FakeModerationWebhookEventStore } from '../../test/utils/moderation-webhook-event-store.fake';

const SECRET = 'ordering-test-secret';
const TOLERANCE = 300;
/** Distinctive marker so a leak of confession text is detectable. */
const CONFESSION_TEXT = 'synthetic-confession-text-2536';

const nowSeconds = () => Math.floor(Date.now() / 1000);

function sign(payload: unknown, offsetSeconds = 0, secret = SECRET) {
  const timestamp = String(nowSeconds() + offsetSeconds);
  const hmac = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${JSON.stringify(payload)}`)
    .digest('hex');
  return `t=${timestamp},v1=${hmac}`;
}

function event(
  moderationStatus: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    eventId: `evt-${crypto.randomUUID()}`,
    confessionId: 'conf-1',
    moderationScore: 0.5,
    moderationFlags: ['spam'],
    moderationStatus,
    details: { spam: 0.5 },
    timestamp: new Date().toISOString(),
    ...overrides,
  } as any;
}

describe('ModerationWebhookController — ordering and transitions (#2536)', () => {
  let store: FakeModerationWebhookEventStore;
  let rows: Map<string, Record<string, any>>;
  let findOne: jest.Mock;
  let save: jest.Mock;
  let syncWebhookResult: jest.Mock;
  let auditLog: { log: jest.Mock };
  let emitter: { emit: jest.Mock };
  let cache: { del: jest.Mock; delPattern: jest.Mock };
  let controller: ModerationWebhookController;
  let logged: unknown[][];

  const seed = (id: string, moderationStatus: ModerationStatus) =>
    rows.set(id, {
      id,
      message: CONFESSION_TEXT,
      moderationStatus,
      moderationScore: 0,
      isHidden: false,
      requiresReview: false,
    });

  const statusOf = (id = 'conf-1') => rows.get(id)!.moderationStatus;

  const deliver = (payload: any, offsetSeconds = 0) =>
    controller.handleModerationResults(payload, sign(payload, offsetSeconds));

  const auditReasons = () =>
    auditLog.log.mock.calls
      .filter(([e]) => e.actionType === AuditActionType.WEBHOOK_REJECTED)
      .map(([e]) => e.metadata.reason);

  beforeEach(() => {
    store = new FakeModerationWebhookEventStore();
    rows = new Map();
    seed('conf-1', ModerationStatus.PENDING);

    findOne = jest.fn(async ({ where }: { where: { id: string } }) => {
      const row = rows.get(where.id);
      return row ? { ...row } : null;
    });
    save = jest.fn(async (value: Record<string, any>) => {
      rows.set(value.id, { ...value });
      return value;
    });
    syncWebhookResult = jest
      .fn()
      .mockResolvedValue({ log: { id: 'log' }, isIdempotent: false });
    auditLog = { log: jest.fn().mockResolvedValue(undefined) };
    emitter = { emit: jest.fn() };
    cache = {
      del: jest.fn().mockResolvedValue(undefined),
      delPattern: jest.fn().mockResolvedValue(undefined),
    };

    const config: Record<string, unknown> = {
      WEBHOOK_SECRET: SECRET,
      WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS: TOLERANCE,
    };
    controller = new ModerationWebhookController(
      {
        get: jest.fn((key: string, def?: unknown) =>
          key in config ? config[key] : def,
        ),
      } as any,
      emitter as unknown as EventEmitter2,
      {
        manager: {
          transaction: jest.fn(async (work: (m: unknown) => Promise<unknown>) =>
            store.runInTransaction(
              { getRepository: () => ({ findOne, save }) },
              work,
            ),
          ),
        },
      } as any,
      { syncWebhookResult } as any,
      auditLog as any,
      store as any,
      cache as any,
    );

    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logged.push(args);
        });
    }
  });

  afterEach(() => jest.restoreAllMocks());

  describe('out-of-order (stale) events', () => {
    it('ignores an older event delivered after a newer one', async () => {
      const newer = event(ModerationStatus.REJECTED);
      const older = event(ModerationStatus.FLAGGED);

      await deliver(newer, -10);
      jest.clearAllMocks();
      const result = await deliver(older, -60);

      expect(result).toEqual({
        success: true,
        confessionId: 'conf-1',
        status: ModerationStatus.REJECTED,
        isIdempotent: true,
        ignored: 'superseded_event',
      });
      expect(statusOf()).toBe(ModerationStatus.REJECTED);
      expect(save).not.toHaveBeenCalled();
      expect(syncWebhookResult).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(cache.del).not.toHaveBeenCalled();
      expect(auditReasons()).toEqual(['superseded_event']);
    });

    it('records the superseded event so its retries stay idempotent', async () => {
      const newer = event(ModerationStatus.REJECTED);
      const older = event(ModerationStatus.FLAGGED);
      await deliver(newer, -10);
      await deliver(older, -60);
      expect(store.committed.has(older.eventId)).toBe(true);

      jest.clearAllMocks();
      const retry = await deliver(older, 0);

      expect(retry).toMatchObject({ success: true, isIdempotent: true });
      expect(statusOf()).toBe(ModerationStatus.REJECTED);
      expect(save).not.toHaveBeenCalled();
      expect(auditReasons()).toEqual(['replayed_event_id']);
    });

    it('applies events delivered in signing order', async () => {
      await deliver(event(ModerationStatus.FLAGGED), -60);
      await deliver(event(ModerationStatus.REJECTED), -10);

      expect(statusOf()).toBe(ModerationStatus.REJECTED);
      expect(save).toHaveBeenCalledTimes(2);
    });

    it('applies events signed in the same second in arrival order', async () => {
      await deliver(event(ModerationStatus.FLAGGED), -5);
      await deliver(event(ModerationStatus.REJECTED), -5);

      expect(statusOf()).toBe(ModerationStatus.REJECTED);
      expect(save).toHaveBeenCalledTimes(2);
    });

    it('orders events per confession only', async () => {
      seed('conf-2', ModerationStatus.PENDING);

      await deliver(event(ModerationStatus.REJECTED), -10);
      const other = await deliver(
        event(ModerationStatus.FLAGGED, { confessionId: 'conf-2' }),
        -60,
      );

      expect(other).toMatchObject({ isIdempotent: false });
      expect(statusOf('conf-2')).toBe(ModerationStatus.FLAGGED);
    });
  });

  describe('monotonic transitions', () => {
    it('follows allowed transitions: pending -> flagged -> rejected', async () => {
      await deliver(event(ModerationStatus.FLAGGED), -20);
      expect(statusOf()).toBe(ModerationStatus.FLAGGED);

      await deliver(event(ModerationStatus.REJECTED), -10);
      expect(statusOf()).toBe(ModerationStatus.REJECTED);
      expect(rows.get('conf-1')!.isHidden).toBe(true);
    });

    it.each([
      [ModerationStatus.REJECTED, ModerationStatus.APPROVED],
      [ModerationStatus.REJECTED, ModerationStatus.PENDING],
      [ModerationStatus.HIDDEN, ModerationStatus.APPROVED],
      [ModerationStatus.RESOLVED, ModerationStatus.APPROVED],
      [ModerationStatus.FLAGGED, ModerationStatus.APPROVED],
      [ModerationStatus.FLAGGED, ModerationStatus.PENDING],
      [ModerationStatus.APPROVED, ModerationStatus.PENDING],
    ])('does not move %s -> %s', async (from, to) => {
      seed('conf-1', from);

      const result = await deliver(event(to));

      expect(result).toEqual({
        success: true,
        confessionId: 'conf-1',
        status: from,
        isIdempotent: true,
        ignored: 'invalid_transition',
      });
      expect(statusOf()).toBe(from);
      expect(save).not.toHaveBeenCalled();
      expect(syncWebhookResult).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(auditReasons()).toEqual(['invalid_transition']);
    });

    it('rejects an unknown status instead of writing it', async () => {
      const result = await deliver(event('approved-by-attacker'));

      expect(result).toMatchObject({ ignored: 'invalid_transition' });
      expect(statusOf()).toBe(ModerationStatus.PENDING);
    });

    it('allows a re-score that keeps the current status', async () => {
      seed('conf-1', ModerationStatus.FLAGGED);

      const result = await deliver(
        event(ModerationStatus.FLAGGED, { moderationScore: 0.97 }),
      );

      expect(result).toMatchObject({ isIdempotent: false });
      expect(rows.get('conf-1')!.moderationScore).toBe(0.97);
    });

    it('records an ignored transition so a retry is not re-evaluated', async () => {
      seed('conf-1', ModerationStatus.REJECTED);
      const attempt = event(ModerationStatus.APPROVED);
      await deliver(attempt);

      // A moderator reopens the confession; the old provider event must not
      // then apply on retry.
      seed('conf-1', ModerationStatus.PENDING);
      const retry = await deliver(attempt);

      expect(retry).toMatchObject({ isIdempotent: true });
      expect(statusOf()).toBe(ModerationStatus.PENDING);
    });
  });

  describe('timestamp tolerance', () => {
    it('accepts a delivery just inside the tolerance window', async () => {
      await expect(
        deliver(event(ModerationStatus.FLAGGED), -(TOLERANCE - 2)),
      ).resolves.toMatchObject({ success: true, isIdempotent: false });
    });

    it('rejects a delivery just outside the tolerance window', async () => {
      await expect(
        deliver(event(ModerationStatus.FLAGGED), -(TOLERANCE + 2)),
      ).rejects.toThrow(UnauthorizedException);
      expect(auditReasons()).toEqual(['stale_timestamp']);
    });

    it('never lets an unverified stale delivery change moderation state', async () => {
      // Old timestamp + bogus signature: rejected before the HMAC is checked,
      // so nothing in it may be trusted or persisted.
      const forged = event(ModerationStatus.APPROVED, { moderationScore: 0 });
      const header = `t=${nowSeconds() - 3600},v1=${'0'.repeat(64)}`;

      await expect(
        controller.handleModerationResults(forged, header),
      ).rejects.toThrow(UnauthorizedException);

      expect(syncWebhookResult).not.toHaveBeenCalled();
      expect(store.claim).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(statusOf()).toBe(ModerationStatus.PENDING);
    });
  });

  it('keeps signatures, secrets, payload bodies and confession text out of logs and audit entries', async () => {
    const payload = event(ModerationStatus.REJECTED, {
      details: { 'provider-raw-detail-2536': 0.99 },
    });
    const header = sign(payload, -10);
    const older = event(ModerationStatus.FLAGGED);

    await controller.handleModerationResults(payload, header);
    await deliver(older, -60); // superseded
    await deliver(event(ModerationStatus.APPROVED)); // invalid transition
    await controller.handleModerationResults(payload, header); // replay
    await deliver(event(ModerationStatus.FLAGGED), -(TOLERANCE + 60)).catch(
      () => undefined,
    ); // stale

    const sinks = JSON.stringify([logged, auditLog.log.mock.calls]);
    expect(sinks).not.toContain(header.split('v1=')[1]);
    expect(sinks).not.toContain(SECRET);
    expect(sinks).not.toContain(CONFESSION_TEXT);
    expect(sinks).not.toContain('provider-raw-detail-2536');
    expect(sinks).not.toContain(JSON.stringify(payload));
  });
});
