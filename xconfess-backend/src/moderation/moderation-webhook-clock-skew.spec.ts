/**
 * Issue #2557: deterministic coverage of the moderation webhook timestamp
 * policy — stale and future timestamps, the accepted clock skew, the
 * configurable/bounded window and replay identifiers. All tests pin the
 * clock, so window edges are exact and never flaky.
 */
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as crypto from 'crypto';
import { ModerationStatus } from './ai-moderation.service';
import { ModerationWebhookController } from './moderation-webhook.controller';
import {
  DEFAULT_MAX_CLOCK_SKEW_SECONDS,
  DEFAULT_TOLERANCE_SECONDS,
  evaluateWebhookTimestamp,
  MAX_EVENT_RETENTION_HOURS,
  MAX_TOLERANCE_SECONDS,
  MIN_TOLERANCE_SECONDS,
  resolveWebhookReplayPolicy,
} from './moderation-webhook-replay-policy';
import { AuditActionType } from '../audit-log/audit-log.entity';
import { FakeModerationWebhookEventStore } from '../../test/utils/moderation-webhook-event-store.fake';

const SECRET = 'clock-skew-test-secret';
const NOW_SECONDS = 1_800_000_000; // fixed instant: 2027-01-15T08:00:00Z
const NOW_MS = NOW_SECONDS * 1000;

const configFrom =
  (values: Record<string, unknown>) =>
  (key: string): unknown =>
    values[key];

describe('resolveWebhookReplayPolicy (#2557)', () => {
  it('uses documented defaults when nothing is configured', () => {
    const policy = resolveWebhookReplayPolicy(configFrom({}));
    expect(policy.toleranceSeconds).toBe(DEFAULT_TOLERANCE_SECONDS);
    expect(policy.maxClockSkewSeconds).toBe(DEFAULT_MAX_CLOCK_SKEW_SECONDS);
    expect(policy.eventRetentionMs).toBe(72 * 3600 * 1000);
  });

  it('reads string values from the environment', () => {
    const policy = resolveWebhookReplayPolicy(
      configFrom({
        WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS: '120',
        WEBHOOK_MAX_CLOCK_SKEW_SECONDS: '15',
        WEBHOOK_EVENT_RETENTION_HOURS: '24',
      }),
    );
    expect(policy).toEqual({
      toleranceSeconds: 120,
      maxClockSkewSeconds: 15,
      eventRetentionMs: 24 * 3600 * 1000,
    });
  });

  it.each([
    ['above the maximum', '86400', MAX_TOLERANCE_SECONDS],
    ['below the minimum', '1', MIN_TOLERANCE_SECONDS],
    ['negative', '-50', MIN_TOLERANCE_SECONDS],
    ['not a number', 'abc', DEFAULT_TOLERANCE_SECONDS],
    ['empty', '', DEFAULT_TOLERANCE_SECONDS],
  ])('clamps a tolerance %s', (_label, raw, expected) => {
    const policy = resolveWebhookReplayPolicy(
      configFrom({ WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS: raw }),
    );
    expect(policy.toleranceSeconds).toBe(expected);
  });

  it('never lets the accepted clock skew exceed the tolerance', () => {
    const policy = resolveWebhookReplayPolicy(
      configFrom({
        WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS: '60',
        WEBHOOK_MAX_CLOCK_SKEW_SECONDS: '900',
      }),
    );
    expect(policy.maxClockSkewSeconds).toBe(60);
  });

  it('allows disabling forward skew entirely and clamps negative skew to 0', () => {
    expect(
      resolveWebhookReplayPolicy(
        configFrom({ WEBHOOK_MAX_CLOCK_SKEW_SECONDS: '0' }),
      ).maxClockSkewSeconds,
    ).toBe(0);
    expect(
      resolveWebhookReplayPolicy(
        configFrom({ WEBHOOK_MAX_CLOCK_SKEW_SECONDS: '-10' }),
      ).maxClockSkewSeconds,
    ).toBe(0);
  });

  it('keeps replay identifiers for longer than any signature stays fresh', () => {
    for (const tolerance of [
      MIN_TOLERANCE_SECONDS,
      300,
      MAX_TOLERANCE_SECONDS,
    ]) {
      const policy = resolveWebhookReplayPolicy(
        configFrom({
          WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS: String(tolerance),
          WEBHOOK_MAX_CLOCK_SKEW_SECONDS: String(tolerance),
          // 1 hour is the smallest configurable retention.
          WEBHOOK_EVENT_RETENTION_HOURS: '0',
        }),
      );
      const freshForMs =
        (policy.maxClockSkewSeconds + policy.toleranceSeconds) * 1000;
      expect(policy.eventRetentionMs).toBeGreaterThanOrEqual(freshForMs);
    }
  });

  it('bounds the retention of replay identifiers', () => {
    const policy = resolveWebhookReplayPolicy(
      configFrom({ WEBHOOK_EVENT_RETENTION_HOURS: '999999' }),
    );
    expect(policy.eventRetentionMs).toBe(
      MAX_EVENT_RETENTION_HOURS * 3600 * 1000,
    );
  });
});

describe('evaluateWebhookTimestamp window edges (#2557)', () => {
  const policy = { toleranceSeconds: 300, maxClockSkewSeconds: 60 };
  const at = (offset: number) => String(NOW_SECONDS + offset);

  it.each([
    ['exactly now', 0],
    ['exactly at the tolerance edge', -300],
    ['exactly at the clock-skew edge', 60],
    ['slightly in the past', -1],
    ['slightly in the future', 1],
  ])('accepts a timestamp %s', (_label, offset) => {
    expect(evaluateWebhookTimestamp(at(offset), NOW_MS, policy)).toMatchObject({
      ok: true,
      signedAtSeconds: NOW_SECONDS + offset,
    });
  });

  it('rejects one second past the tolerance as stale', () => {
    expect(evaluateWebhookTimestamp(at(-301), NOW_MS, policy)).toEqual({
      ok: false,
      reason: 'stale_timestamp',
      offsetSeconds: -301,
    });
  });

  it('rejects one second past the allowed clock skew as future', () => {
    expect(evaluateWebhookTimestamp(at(61), NOW_MS, policy)).toEqual({
      ok: false,
      reason: 'future_timestamp',
      offsetSeconds: 61,
    });
  });

  it('accounts for sub-second receiver time at the edges', () => {
    // Receiver clock is 500ms past the whole second.
    expect(evaluateWebhookTimestamp(at(-300), NOW_MS + 500, policy).ok).toBe(
      false,
    );
    expect(evaluateWebhookTimestamp(at(60), NOW_MS - 500, policy).ok).toBe(
      false,
    );
    expect(evaluateWebhookTimestamp(at(60), NOW_MS + 500, policy).ok).toBe(
      true,
    );
  });

  it('rejects every future timestamp when skew is configured to 0', () => {
    const strict = { toleranceSeconds: 300, maxClockSkewSeconds: 0 };
    expect(evaluateWebhookTimestamp(at(0), NOW_MS, strict).ok).toBe(true);
    expect(evaluateWebhookTimestamp(at(1), NOW_MS, strict)).toMatchObject({
      ok: false,
      reason: 'future_timestamp',
    });
  });

  it.each([
    '',
    '0',
    '1e9',
    '12.5',
    '-100',
    '0x10',
    ' 1800000000',
    '1234567890123',
  ])('rejects malformed timestamp %p as invalid', (raw) => {
    expect(evaluateWebhookTimestamp(raw, NOW_MS, policy)).toEqual({
      ok: false,
      reason: 'invalid_timestamp',
    });
  });
});

describe('ModerationWebhookController clock skew handling (#2557)', () => {
  let store: FakeModerationWebhookEventStore;
  let findOne: jest.Mock;
  let save: jest.Mock;
  let syncWebhookResult: jest.Mock;
  let auditLog: { log: jest.Mock };
  let config: Record<string, unknown>;

  const sign = (payload: unknown, offsetSeconds: number) => {
    const timestamp = String(NOW_SECONDS + offsetSeconds);
    const hmac = crypto
      .createHmac('sha256', SECRET)
      .update(`${timestamp}.${JSON.stringify(payload)}`)
      .digest('hex');
    return { header: `t=${timestamp},v1=${hmac}`, hmac };
  };

  const buildPayload = (eventId: string = crypto.randomUUID()) =>
    ({
      eventId,
      confessionId: 'conf-1',
      moderationScore: 0.8,
      moderationFlags: ['spam'],
      moderationStatus: ModerationStatus.FLAGGED,
      details: { spam: 0.8 },
      timestamp: new Date(NOW_MS).toISOString(),
    }) as any;

  const createController = () =>
    new ModerationWebhookController(
      {
        get: jest.fn((key: string, def?: unknown) =>
          key in config ? config[key] : def,
        ),
      } as any,
      { emit: jest.fn() } as unknown as EventEmitter2,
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
    );

  const rejections = () =>
    auditLog.log.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.actionType === AuditActionType.WEBHOOK_REJECTED);

  beforeEach(() => {
    jest.useFakeTimers({
      now: NOW_MS,
      doNotFake: ['setImmediate', 'nextTick'],
    });
    store = new FakeModerationWebhookEventStore();
    findOne = jest.fn().mockResolvedValue({
      id: 'conf-1',
      message: 'confession text that must not be logged',
      moderationStatus: ModerationStatus.PENDING,
    });
    save = jest.fn().mockImplementation(async (value) => value);
    syncWebhookResult = jest
      .fn()
      .mockResolvedValue({ log: { id: 'log' }, isIdempotent: false });
    auditLog = { log: jest.fn().mockResolvedValue(undefined) };
    config = {
      WEBHOOK_SECRET: SECRET,
      WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS: '300',
      WEBHOOK_MAX_CLOCK_SKEW_SECONDS: '60',
    };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('accepts a delivery signed exactly at the tolerance edge', async () => {
    const payload = buildPayload();
    await expect(
      createController().handleModerationResults(
        payload,
        sign(payload, -300).header,
      ),
    ).resolves.toMatchObject({ success: true, isIdempotent: false });
  });

  it('accepts a delivery signed exactly at the clock-skew edge', async () => {
    const payload = buildPayload();
    await expect(
      createController().handleModerationResults(
        payload,
        sign(payload, 60).header,
      ),
    ).resolves.toMatchObject({ success: true });
  });

  it('rejects a stale delivery without persisting the unverified payload', async () => {
    const payload = buildPayload();
    await expect(
      createController().handleModerationResults(
        payload,
        sign(payload, -301).header,
      ),
    ).rejects.toThrow(UnauthorizedException);

    expect(rejections().map((e) => e.metadata.reason)).toEqual([
      'stale_timestamp',
    ]);
    expect(syncWebhookResult).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(store.claim).not.toHaveBeenCalled();
  });

  it('rejects a future delivery past the skew without persisting anything', async () => {
    const payload = buildPayload();
    await expect(
      createController().handleModerationResults(
        payload,
        sign(payload, 61).header,
      ),
    ).rejects.toThrow(UnauthorizedException);

    expect(rejections().map((e) => e.metadata.reason)).toEqual([
      'future_timestamp',
    ]);
    expect(syncWebhookResult).not.toHaveBeenCalled();
    expect(store.claim).not.toHaveBeenCalled();
  });

  it('honours a configured stricter policy', async () => {
    config.WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = '60';
    config.WEBHOOK_MAX_CLOCK_SKEW_SECONDS = '0';
    const controller = createController();

    const past = buildPayload();
    await expect(
      controller.handleModerationResults(past, sign(past, -61).header),
    ).rejects.toThrow(UnauthorizedException);

    const future = buildPayload();
    await expect(
      controller.handleModerationResults(future, sign(future, 1).header),
    ).rejects.toThrow(UnauthorizedException);

    const edge = buildPayload();
    await expect(
      controller.handleModerationResults(edge, sign(edge, -60).header),
    ).resolves.toMatchObject({ success: true });
  });

  it('rejects a malformed timestamp as a bad request', async () => {
    const payload = buildPayload();
    const { hmac } = sign(payload, 0);
    await expect(
      createController().handleModerationResults(payload, `t=1.5e9,v1=${hmac}`),
    ).rejects.toThrow(BadRequestException);
    expect(rejections().map((e) => e.metadata.reason)).toEqual([
      'invalid_timestamp',
    ]);
  });

  it('a replayed event ID re-signed inside the window is applied only once', async () => {
    const controller = createController();
    const payload = buildPayload('evt-replay-1');

    await controller.handleModerationResults(
      payload,
      sign(payload, -10).header,
    );
    jest.setSystemTime(NOW_MS + 30_000);
    const replay = await controller.handleModerationResults(
      payload,
      sign(payload, 30).header,
    );

    expect(replay).toMatchObject({ success: true, isIdempotent: true });
    expect(save).toHaveBeenCalledTimes(1);
    expect(rejections().map((e) => e.metadata.reason)).toContain(
      'replayed_event_id',
    );
  });

  it('a captured delivery replayed after the window closes is rejected as stale', async () => {
    const controller = createController();
    const payload = buildPayload('evt-replay-2');
    const captured = sign(payload, 0).header;

    await controller.handleModerationResults(payload, captured);
    jest.setSystemTime(NOW_MS + 301_000);

    await expect(
      controller.handleModerationResults(payload, captured),
    ).rejects.toThrow(UnauthorizedException);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('never exposes the signature, secret or payload body in audit or rejection details', async () => {
    const payload = buildPayload();
    const { header, hmac } = sign(payload, -301);

    await expect(
      createController().handleModerationResults(payload, header),
    ).rejects.toThrow(UnauthorizedException);

    const audited = JSON.stringify(auditLog.log.mock.calls);
    expect(audited).not.toContain(hmac);
    expect(audited).not.toContain(SECRET);
    expect(audited).not.toContain('confession text that must not be logged');
    expect(audited).not.toContain('"moderationScore"');
  });
});
