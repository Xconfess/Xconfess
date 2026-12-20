import { HttpStatus } from '@nestjs/common';
import { ModerationStatus } from './ai-moderation.service';
import {
  assertFreshModerationVersion,
  STALE_MODERATION_VERSION_REASON,
  StaleModerationVersionError,
} from './moderation-concurrency';
import { ModerationRepositoryService } from './moderation-repository.service';
import { ModerationController } from './moderation.controller';
import { ModerationLog } from './entities/moderation-log.entity';
import { AppException } from '../common/errors/app-exception';
import { ErrorCode } from '../common/errors/error-codes';

/**
 * Issue #2554: concurrent moderator actions must not overwrite a newer
 * moderation state. Stale writes are rejected with a documented 409.
 */

const CONFESSION_BODY = 'private confession text that must never leak';
const INITIAL_UPDATED_AT = new Date('2026-01-01T00:00:00.000Z');

function buildRow(overrides: Partial<ModerationLog> = {}): ModerationLog {
  return {
    id: 'log-1',
    confessionId: 'confession-1',
    userId: 'user-1',
    content: CONFESSION_BODY,
    moderationScore: 0.5,
    moderationFlags: [],
    moderationStatus: ModerationStatus.FLAGGED,
    details: null,
    requiresReview: true,
    reviewed: false,
    reviewedBy: null,
    reviewedAt: null,
    reviewNotes: null,
    autoActioned: false,
    apiProvider: 'fallback',
    metadata: null,
    createdAt: new Date('2025-12-31T00:00:00.000Z'),
    updatedAt: INITIAL_UPDATED_AT,
    ...overrides,
  } as unknown as ModerationLog;
}

/**
 * Minimal in-memory stand-in for a Postgres row guarded by
 * `SELECT ... FOR UPDATE`: transactions that lock the row are serialized,
 * reads return a snapshot, and `save` commits the change.
 */
class LockedRowStore {
  row: ModerationLog;
  saves = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(row: ModerationLog) {
    this.row = row;
  }

  transaction = jest.fn(
    async (work: (manager: unknown) => Promise<unknown>) => {
      let release!: () => void;
      const previous = this.queue;
      this.queue = new Promise<void>((resolve) => (release = resolve));
      await previous;
      try {
        const manager = {
          getRepository: () => ({
            findOne: async () => {
              // Yield so racing callers genuinely interleave.
              await new Promise((resolve) => setImmediate(resolve));
              return { ...this.row } as ModerationLog;
            },
            save: async (entity: ModerationLog) => {
              await new Promise((resolve) => setImmediate(resolve));
              this.saves += 1;
              this.row = { ...entity } as ModerationLog;
              return { ...entity } as ModerationLog;
            },
          }),
        };
        return await work(manager);
      } finally {
        release();
      }
    },
  );
}

function buildService(store: LockedRowStore) {
  const auditLogService = {
    logModerationStateTransition: jest.fn().mockResolvedValue(undefined),
  };
  const service = new ModerationRepositoryService(
    {} as any,
    { transaction: store.transaction } as any,
    auditLogService as any,
  );
  return { service, auditLogService };
}

describe('assertFreshModerationVersion (#2554)', () => {
  const current = {
    moderationStatus: ModerationStatus.FLAGGED,
    updatedAt: INITIAL_UPDATED_AT,
  };

  it('accepts when no preconditions are supplied (backward compatible)', () => {
    expect(() => assertFreshModerationVersion(current)).not.toThrow();
    expect(() => assertFreshModerationVersion(current, {})).not.toThrow();
  });

  it('accepts matching state and version token', () => {
    expect(() =>
      assertFreshModerationVersion(current, {
        expectedState: ModerationStatus.FLAGGED,
        expectedUpdatedAt: INITIAL_UPDATED_AT.toISOString(),
      }),
    ).not.toThrow();
  });

  it('accepts an equivalent timestamp in another ISO offset', () => {
    expect(() =>
      assertFreshModerationVersion(current, {
        expectedUpdatedAt: '2026-01-01T01:00:00.000+01:00',
      }),
    ).not.toThrow();
  });

  it('rejects a mismatched expected state', () => {
    expect(() =>
      assertFreshModerationVersion(current, {
        expectedState: ModerationStatus.PENDING,
      }),
    ).toThrow(StaleModerationVersionError);
  });

  it('rejects an older version token', () => {
    expect(() =>
      assertFreshModerationVersion(current, {
        expectedUpdatedAt: '2025-12-31T23:59:59.999Z',
      }),
    ).toThrow(StaleModerationVersionError);
  });

  it('rejects an unparseable version token or a row without a version', () => {
    expect(() =>
      assertFreshModerationVersion(current, { expectedUpdatedAt: 'nope' }),
    ).toThrow(StaleModerationVersionError);
    expect(() =>
      assertFreshModerationVersion(
        { moderationStatus: ModerationStatus.FLAGGED, updatedAt: null },
        { expectedUpdatedAt: INITIAL_UPDATED_AT },
      ),
    ).toThrow(StaleModerationVersionError);
  });

  it('carries the current state and version on the error', () => {
    try {
      assertFreshModerationVersion(current, {
        expectedState: ModerationStatus.PENDING,
      });
      fail('expected a stale version error');
    } catch (err) {
      expect(err).toBeInstanceOf(StaleModerationVersionError);
      const stale = err as StaleModerationVersionError;
      expect(stale.currentState).toBe(ModerationStatus.FLAGGED);
      expect(stale.currentUpdatedAt).toEqual(INITIAL_UPDATED_AT);
    }
  });
});

describe('ModerationRepositoryService.transitionState stale writes (#2554)', () => {
  const alice = { id: 'admin-alice' };
  const bob = { id: 'admin-bob' };

  it('rejects a stale expected state without writing or auditing', async () => {
    const store = new LockedRowStore(buildRow());
    const { service, auditLogService } = buildService(store);

    await expect(
      service.transitionState(
        'log-1',
        ModerationStatus.RESOLVED,
        alice,
        'resolving',
        undefined,
        {},
        { expectedState: ModerationStatus.PENDING },
      ),
    ).rejects.toBeInstanceOf(StaleModerationVersionError);

    expect(store.saves).toBe(0);
    expect(store.row.moderationStatus).toBe(ModerationStatus.FLAGGED);
    expect(auditLogService.logModerationStateTransition).not.toHaveBeenCalled();
  });

  it('rejects a stale version token without writing or auditing', async () => {
    const store = new LockedRowStore(buildRow());
    const { service, auditLogService } = buildService(store);

    await expect(
      service.transitionState(
        'log-1',
        ModerationStatus.RESOLVED,
        alice,
        'resolving',
        undefined,
        {},
        { expectedUpdatedAt: '2025-06-01T00:00:00.000Z' },
      ),
    ).rejects.toBeInstanceOf(StaleModerationVersionError);

    expect(store.saves).toBe(0);
    expect(auditLogService.logModerationStateTransition).not.toHaveBeenCalled();
  });

  it('applies a fresh write and advances the version token', async () => {
    const store = new LockedRowStore(buildRow());
    const { service, auditLogService } = buildService(store);

    const saved = await service.transitionState(
      'log-1',
      ModerationStatus.ESCALATED,
      alice,
      'needs senior review',
      undefined,
      {},
      {
        expectedState: ModerationStatus.FLAGGED,
        expectedUpdatedAt: INITIAL_UPDATED_AT.toISOString(),
      },
    );

    expect(saved.moderationStatus).toBe(ModerationStatus.ESCALATED);
    expect(saved.updatedAt.getTime()).toBeGreaterThan(
      INITIAL_UPDATED_AT.getTime(),
    );
    expect(auditLogService.logModerationStateTransition).toHaveBeenCalledTimes(
      1,
    );
  });

  it('advances the version token even when the clock has not moved', async () => {
    const future = new Date(Date.now() + 60_000);
    const store = new LockedRowStore(buildRow({ updatedAt: future }));
    const { service } = buildService(store);

    const saved = await service.transitionState(
      'log-1',
      ModerationStatus.ESCALATED,
      alice,
      'needs senior review',
    );

    expect(saved.updatedAt.getTime()).toBe(future.getTime() + 1);
  });

  it('race: two moderators acting on the same version lose no update', async () => {
    const store = new LockedRowStore(buildRow());
    const { service, auditLogService } = buildService(store);
    const seen = {
      expectedState: ModerationStatus.FLAGGED,
      expectedUpdatedAt: INITIAL_UPDATED_AT.toISOString(),
    };

    // Both transitions are individually valid from FLAGGED, and RESOLVED ->
    // ... would also be reachable, so only the version check stops the
    // second writer from clobbering the first.
    const results = await Promise.allSettled([
      service.transitionState(
        'log-1',
        ModerationStatus.HIDDEN,
        alice,
        'hide it',
        undefined,
        {},
        seen,
      ),
      service.transitionState(
        'log-1',
        ModerationStatus.ESCALATED,
        bob,
        'escalate it',
        undefined,
        {},
        seen,
      ),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(StaleModerationVersionError);

    const winner = (fulfilled[0] as PromiseFulfilledResult<ModerationLog>)
      .value;
    expect(store.saves).toBe(1);
    expect(store.row.moderationStatus).toBe(winner.moderationStatus);
    expect(store.row.reviewedBy).toBe(winner.reviewedBy);
    expect(auditLogService.logModerationStateTransition).toHaveBeenCalledTimes(
      1,
    );

    // The loser learns the newer state/version so it can reload and retry.
    const stale = rejected[0].reason as StaleModerationVersionError;
    expect(stale.currentState).toBe(winner.moderationStatus);
    expect(stale.currentUpdatedAt?.getTime()).toBe(winner.updatedAt.getTime());
  });

  it('race: many concurrent writers on one version produce exactly one write', async () => {
    const store = new LockedRowStore(buildRow());
    const { service } = buildService(store);
    const seen = { expectedUpdatedAt: INITIAL_UPDATED_AT.toISOString() };
    const targets = [
      ModerationStatus.ESCALATED,
      ModerationStatus.RESOLVED,
      ModerationStatus.HIDDEN,
      ModerationStatus.REJECTED,
    ];

    const results = await Promise.allSettled(
      targets.map((target, i) =>
        service.transitionState(
          'log-1',
          target,
          { id: `admin-${i}` },
          'racing',
          undefined,
          {},
          seen,
        ),
      ),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(store.saves).toBe(1);
  });

  it('a retry with the refreshed version succeeds after a conflict', async () => {
    const store = new LockedRowStore(buildRow());
    const { service } = buildService(store);
    const seen = { expectedUpdatedAt: INITIAL_UPDATED_AT.toISOString() };

    const first = await service.transitionState(
      'log-1',
      ModerationStatus.ESCALATED,
      alice,
      'escalate',
      undefined,
      {},
      seen,
    );
    await expect(
      service.transitionState(
        'log-1',
        ModerationStatus.RESOLVED,
        bob,
        'resolve',
        undefined,
        {},
        seen,
      ),
    ).rejects.toBeInstanceOf(StaleModerationVersionError);

    const retried = await service.transitionState(
      'log-1',
      ModerationStatus.RESOLVED,
      bob,
      'resolve after reload',
      undefined,
      {},
      {
        expectedState: first.moderationStatus,
        expectedUpdatedAt: first.updatedAt.toISOString(),
      },
    );
    expect(retried.moderationStatus).toBe(ModerationStatus.RESOLVED);
    expect(store.saves).toBe(2);
  });
});

describe('ModerationController transition conflict mapping (#2554)', () => {
  const req = { user: { id: 'admin-1' } };
  const dto = {
    nextState: ModerationStatus.RESOLVED,
    reason: 'resolving',
    expectedState: ModerationStatus.FLAGGED,
    expectedUpdatedAt: INITIAL_UPDATED_AT.toISOString(),
  };

  it('forwards preconditions to the repository service', async () => {
    const repo = {
      transitionState: jest.fn().mockResolvedValue({ id: 'log-1' }),
    };
    const controller = new ModerationController({} as any, repo as any);

    await controller.transitionModeration('log-1', dto as any, req);

    expect(repo.transitionState).toHaveBeenCalledWith(
      'log-1',
      ModerationStatus.RESOLVED,
      expect.objectContaining({ id: 'admin-1' }),
      'resolving',
      undefined,
      { allowReopen: false },
      {
        expectedState: ModerationStatus.FLAGGED,
        expectedUpdatedAt: INITIAL_UPDATED_AT.toISOString(),
      },
    );
  });

  it('maps a stale write to a documented 409 CONFLICT without leaking content', async () => {
    const newer = new Date('2026-01-02T00:00:00.000Z');
    const repo = {
      transitionState: jest
        .fn()
        .mockRejectedValue(
          new StaleModerationVersionError(ModerationStatus.ESCALATED, newer),
        ),
    };
    const controller = new ModerationController({} as any, repo as any);

    let caught: unknown;
    try {
      await controller.transitionModeration('log-1', dto as any, req);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AppException);
    const exception = caught as AppException;
    expect(exception.getStatus()).toBe(HttpStatus.CONFLICT);
    const body = exception.getResponse() as Record<string, any>;
    expect(body.code).toBe(ErrorCode.CONFLICT);
    expect(body.details).toEqual({
      reason: STALE_MODERATION_VERSION_REASON,
      currentState: ModerationStatus.ESCALATED,
      currentUpdatedAt: newer.toISOString(),
    });
    expect(JSON.stringify(body)).not.toContain(CONFESSION_BODY);
  });
});
