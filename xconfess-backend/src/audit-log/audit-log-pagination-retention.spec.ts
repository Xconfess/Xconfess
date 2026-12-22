/**
 * Issue #2555: audit log pagination, bounded limits, role checks and
 * retention / legal-hold controls.
 */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { randomUUID } from 'crypto';
import {
  clampAuditLogLimit,
  decodeAuditLogCursor,
  DEFAULT_AUDIT_LOG_PAGE_SIZE,
  encodeAuditLogCursor,
  InvalidAuditLogCursorError,
  MAX_AUDIT_LOG_PAGE_SIZE,
  normalizeAuditLogOffset,
} from './audit-log-pagination';
import { AuditLogService } from './audit-log.service';
import {
  AUDIT_LOG_NOT_ON_LEGAL_HOLD,
  AuditLogRetentionService,
  MAX_AUDIT_LOG_RETENTION_DAYS,
  MIN_AUDIT_LOG_RETENTION_DAYS,
  resolveAuditLogRetentionPolicy,
} from './audit-log-retention.service';
import { AdminController } from '../admin/admin.controller';
import { AdminGuard } from '../auth/admin.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

interface Row {
  id: string;
  createdAt: Date;
  metadata?: Record<string, unknown> | null;
}

/**
 * Tiny query-builder double that *executes* the clauses AuditLogService
 * builds for the createdAt ordering, over an in-memory table. It lets the
 * tests prove pages never overlap or skip rows.
 */
function createExecutingQueryBuilder(table: Row[]) {
  const state: {
    comparator?: '<' | '>';
    params: Record<string, any>;
    orders: Array<[string, 'ASC' | 'DESC']>;
    limit?: number;
    offset?: number;
  } = { params: {}, orders: [] };

  const qb: any = {
    leftJoinAndSelect: jest.fn(() => qb),
    andWhere: jest.fn((sql: string, params?: Record<string, any>) => {
      const match = /\(audit_log\.createdAt, audit_log\.id\) ([<>])/.exec(sql);
      if (match) state.comparator = match[1] as '<' | '>';
      Object.assign(state.params, params ?? {});
      return qb;
    }),
    orderBy: jest.fn((column: string, order: 'ASC' | 'DESC') => {
      state.orders = [[column, order]];
      return qb;
    }),
    addOrderBy: jest.fn((column: string, order: 'ASC' | 'DESC') => {
      state.orders.push([column, order]);
      return qb;
    }),
    limit: jest.fn((value: number) => {
      state.limit = value;
      return qb;
    }),
    offset: jest.fn((value: number) => {
      state.offset = value;
      return qb;
    }),
    getManyAndCount: jest.fn(async () => {
      let rows = [...table];
      if (state.comparator) {
        const cursorRow = table.find((r) => r.id === state.params.cursorId);
        const pivotTime = (
          cursorRow?.createdAt ?? state.params.cursorCreatedAt
        ).getTime();
        const pivotId = state.params.cursorId as string;
        rows = rows.filter((r) => {
          const t = r.createdAt.getTime();
          const cmp =
            t === pivotTime ? r.id.localeCompare(pivotId) : t - pivotTime;
          return state.comparator === '<' ? cmp < 0 : cmp > 0;
        });
      }
      const direction = state.orders[0]?.[1] === 'ASC' ? 1 : -1;
      rows.sort((a, b) => {
        const byTime = a.createdAt.getTime() - b.createdAt.getTime();
        return (byTime !== 0 ? byTime : a.id.localeCompare(b.id)) * direction;
      });
      const total = rows.length;
      const start = state.offset ?? 0;
      return [rows.slice(start, start + (state.limit ?? rows.length)), total];
    }),
  };
  return { qb, state };
}

function createService(table: Row[]) {
  const holder: { last?: ReturnType<typeof createExecutingQueryBuilder> } = {};
  const repository = {
    createQueryBuilder: jest.fn(() => {
      holder.last = createExecutingQueryBuilder(table);
      return holder.last.qb;
    }),
  };
  const service = new AuditLogService(repository as any, {} as any);
  return { service, holder };
}

const uuidAt = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

describe('audit log pagination helpers (#2555)', () => {
  it.each([
    [undefined, DEFAULT_AUDIT_LOG_PAGE_SIZE],
    ['abc', DEFAULT_AUDIT_LOG_PAGE_SIZE],
    [NaN, DEFAULT_AUDIT_LOG_PAGE_SIZE],
    [0, 1],
    [-5, 1],
    [25, 25],
    ['50', 50],
    [MAX_AUDIT_LOG_PAGE_SIZE + 1, MAX_AUDIT_LOG_PAGE_SIZE],
    [1_000_000, MAX_AUDIT_LOG_PAGE_SIZE],
  ])('clamps limit %p to %p', (raw, expected) => {
    expect(clampAuditLogLimit(raw)).toBe(expected);
  });

  it.each([
    [undefined, 0],
    [-1, 0],
    ['x', 0],
    [40, 40],
  ])('normalizes offset %p to %p', (raw, expected) => {
    expect(normalizeAuditLogOffset(raw)).toBe(expected);
  });

  it('round-trips a cursor through an opaque URL-safe token', () => {
    const cursor = {
      createdAt: new Date('2026-05-01T10:00:00.123Z'),
      id: randomUUID(),
    };
    const token = encodeAuditLogCursor(cursor);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeAuditLogCursor(token)).toEqual(cursor);
  });

  it.each([
    ['empty', ''],
    ['not base64url', 'a+b/c='],
    ['not JSON', Buffer.from('nope').toString('base64url')],
    ['JSON scalar', Buffer.from('42').toString('base64url')],
    [
      'non-uuid id',
      Buffer.from(
        JSON.stringify({ t: '2026-01-01T00:00:00Z', id: "1' OR 1=1" }),
      ).toString('base64url'),
    ],
    [
      'bad date',
      Buffer.from(
        JSON.stringify({ t: 'yesterday', id: randomUUID() }),
      ).toString('base64url'),
    ],
    ['oversized', 'a'.repeat(300)],
  ])('rejects a %s cursor', (_label, token) => {
    expect(() => decodeAuditLogCursor(token)).toThrow(
      InvalidAuditLogCursorError,
    );
  });
});

describe('AuditLogService.findAll pagination (#2555)', () => {
  // 25 rows; groups of 5 share a millisecond to exercise the tie-breaker.
  const base = Date.parse('2026-06-01T00:00:00.000Z');
  const buildTable = () =>
    Array.from({ length: 25 }, (_, i) => ({
      id: uuidAt(1000 - i * 7),
      createdAt: new Date(base + Math.floor(i / 5) * 1000),
    }));

  async function walk(
    service: AuditLogService,
    pageSize: number,
    order: 'ASC' | 'DESC' = 'DESC',
  ) {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: any = await service.findAll({
        limit: pageSize,
        sortOrder: order,
        cursor: cursor ? decodeAuditLogCursor(cursor) : undefined,
      });
      seen.push(...page.logs.map((log: Row) => log.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 100);
    return { seen, pages };
  }

  it('walks every row exactly once with cursor pagination despite timestamp ties', async () => {
    const table = buildTable();
    const { service } = createService(table);

    const { seen, pages } = await walk(service, 4);

    expect(pages).toBe(7);
    expect(new Set(seen).size).toBe(table.length);
    expect(seen).toHaveLength(table.length);
  });

  it('supports ascending cursor pagination too', async () => {
    const table = buildTable();
    const { service } = createService(table);
    const { seen } = await walk(service, 6, 'ASC');
    expect(new Set(seen).size).toBe(table.length);
  });

  it('does not skip or repeat rows when new entries arrive while paging', async () => {
    const table = buildTable();
    const { service } = createService(table);

    const first: any = await service.findAll({ limit: 10 });
    table.push(
      { id: uuidAt(5000), createdAt: new Date(base + 60_000) },
      { id: uuidAt(5001), createdAt: new Date(base + 60_000) },
    );
    const seen = first.logs.map((l: Row) => l.id);
    let cursor = first.nextCursor;
    while (cursor) {
      const page: any = await service.findAll({
        limit: 10,
        cursor: decodeAuditLogCursor(cursor),
      });
      seen.push(...page.logs.map((l: Row) => l.id));
      cursor = page.nextCursor;
    }

    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
  });

  it('keeps paging when the cursor row itself was purged in between', async () => {
    const table = buildTable();
    const { service } = createService(table);

    const first: any = await service.findAll({ limit: 5 });
    const lastId = first.logs[4].id;
    table.splice(
      table.findIndex((r) => r.id === lastId),
      1,
    );

    const second: any = await service.findAll({
      limit: 5,
      cursor: decodeAuditLogCursor(first.nextCursor),
    });
    expect(second.logs).toHaveLength(5);
    expect(second.logs.map((l: Row) => l.id)).not.toContain(lastId);
  });

  it('returns no nextCursor on the last page', async () => {
    const { service } = createService(buildTable());
    const page: any = await service.findAll({ limit: 100 });
    expect(page.logs).toHaveLength(25);
    expect(page.nextCursor).toBeNull();
  });

  it('bounds the page size and reports the effective limit', async () => {
    const { service, holder } = createService(buildTable());
    const page: any = await service.findAll({ limit: 100_000 });
    expect(page.limit).toBe(MAX_AUDIT_LOG_PAGE_SIZE);
    expect(holder.last!.qb.limit).toHaveBeenCalledWith(
      MAX_AUDIT_LOG_PAGE_SIZE + 1,
    );
  });

  it('keeps offset pagination working with a stable id tie-breaker', async () => {
    const { service, holder } = createService(buildTable());
    const page: any = await service.findAll({ limit: 10, offset: 20 });
    expect(page.logs).toHaveLength(5);
    expect(page.offset).toBe(20);
    expect(holder.last!.qb.addOrderBy).toHaveBeenCalledWith(
      'audit_log.id',
      'DESC',
    );
  });

  it('ignores offset when a cursor is supplied', async () => {
    const { service, holder } = createService(buildTable());
    const first: any = await service.findAll({ limit: 5 });
    await service.findAll({
      limit: 5,
      offset: 15,
      cursor: decodeAuditLogCursor(first.nextCursor),
    });
    expect(holder.last!.qb.offset).toHaveBeenCalledWith(0);
  });

  it('never returns a cursor for non-createdAt sorts and refuses cursor + other sort', async () => {
    const { service } = createService(buildTable());
    const byActor: any = await service.findAll({ limit: 5, sortBy: 'actor' });
    expect(byActor.nextCursor).toBeNull();

    const refused: any = await service.findAll({
      limit: 5,
      sortBy: 'action',
      cursor: { createdAt: new Date(base), id: uuidAt(1) },
    });
    expect(refused.logs).toEqual([]);
  });
});

describe('GET /admin/audit-logs controller (#2555)', () => {
  const buildController = (
    findAll = jest.fn().mockResolvedValue({ logs: [], total: 0 }),
  ) => {
    const controller = new AdminController(
      {} as any,
      {} as any,
      {} as any,
      { findAll } as any,
      {} as any,
    );
    return { controller, findAll };
  };

  const call = (
    controller: AdminController,
    q: { sortBy?: any; limit?: string; offset?: string; cursor?: string } = {},
  ) =>
    controller.getAuditLogs(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      q.sortBy,
      undefined,
      undefined,
      undefined,
      q.limit,
      q.offset,
      q.cursor,
    );

  it('passes a decoded cursor to the service', async () => {
    const { controller, findAll } = buildController();
    const cursor = {
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      id: randomUUID(),
    };

    await call(controller, { cursor: encodeAuditLogCursor(cursor) });

    expect(findAll).toHaveBeenCalledWith(expect.objectContaining({ cursor }));
  });

  it('rejects a tampered cursor with 400', async () => {
    const { controller, findAll } = buildController();
    await expect(
      call(controller, { cursor: 'not-a-cursor' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a cursor combined with a non-createdAt sort with 400', async () => {
    const { controller } = buildController();
    const token = encodeAuditLogCursor({
      createdAt: new Date(),
      id: randomUUID(),
    });
    await expect(
      call(controller, { sortBy: 'actor', cursor: token }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps legacy limit/offset parameters working', async () => {
    const { controller, findAll } = buildController();
    await call(controller, { limit: '50', offset: '100' });
    expect(findAll).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 50, offset: 100, cursor: undefined }),
    );
  });

  it('is protected by JWT authentication and the admin role guard', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      AdminController,
    ) as unknown[];
    expect(guards).toEqual(expect.arrayContaining([JwtAuthGuard, AdminGuard]));
    // No method-level override that could loosen access to the audit log.
    expect(
      Reflect.getMetadata(
        GUARDS_METADATA,
        AdminController.prototype.getAuditLogs,
      ),
    ).toBeUndefined();
  });

  it.each([
    ['unauthenticated', undefined],
    ['a regular user', { id: 1, role: 'user' }],
    ['a moderator-like role', { id: 2, role: 'moderator' }],
  ])('AdminGuard denies %s', (_label, user) => {
    const context = {
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    } as any;
    expect(() => new AdminGuard().canActivate(context)).toThrow(
      ForbiddenException,
    );
  });

  it('AdminGuard admits an admin', () => {
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ user: { id: 3, role: 'admin' } }),
      }),
    } as any;
    expect(new AdminGuard().canActivate(context)).toBe(true);
  });
});

describe('audit log retention policy (#2555)', () => {
  const policyFrom = (values: Record<string, unknown>) =>
    resolveAuditLogRetentionPolicy((key) => values[key]);

  it('is disabled by default (keep forever)', () => {
    expect(policyFrom({})).toEqual({
      retentionDays: null,
      legalHold: false,
      dryRun: false,
      batchSize: 500,
      maxBatches: 20,
    });
  });

  it.each([
    ['0', null],
    ['-1', null],
    ['soon', null],
    ['1', MIN_AUDIT_LOG_RETENTION_DAYS],
    ['365', 365],
    ['100000', MAX_AUDIT_LOG_RETENTION_DAYS],
  ])('bounds AUDIT_LOG_RETENTION_DAYS=%p to %p', (raw, expected) => {
    expect(policyFrom({ AUDIT_LOG_RETENTION_DAYS: raw }).retentionDays).toBe(
      expected,
    );
  });

  it('bounds batch settings and parses flags', () => {
    expect(
      policyFrom({
        AUDIT_LOG_LEGAL_HOLD: 'TRUE',
        AUDIT_LOG_RETENTION_DRY_RUN: 'true',
        AUDIT_LOG_RETENTION_BATCH_SIZE: '999999',
        AUDIT_LOG_RETENTION_MAX_BATCHES: '0',
      }),
    ).toMatchObject({
      legalHold: true,
      dryRun: true,
      batchSize: 5000,
      maxBatches: 1,
    });
  });
});

describe('AuditLogRetentionService.purgeExpired (#2555)', () => {
  const NOW = new Date('2026-12-01T00:00:00.000Z');
  const DAY = 24 * 60 * 60 * 1000;

  function setup(config: Record<string, unknown>, table: Row[]) {
    const deletes: string[][] = [];
    const whereCalls: string[] = [];
    const makeQb = () => {
      let cutoff: Date | undefined;
      let excludeHeld = false;
      let limit = Infinity;
      const eligible = () =>
        table
          .filter((r) => (cutoff ? r.createdAt < cutoff : true))
          .filter((r) => !excludeHeld || r.metadata?.legalHold !== true)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      const qb: any = {
        select: jest.fn(() => qb),
        where: jest.fn((sql: string, params: any) => {
          whereCalls.push(sql);
          cutoff = params?.cutoff;
          return qb;
        }),
        andWhere: jest.fn((sql: string) => {
          whereCalls.push(sql);
          if (sql === AUDIT_LOG_NOT_ON_LEGAL_HOLD) excludeHeld = true;
          return qb;
        }),
        orderBy: jest.fn(() => qb),
        limit: jest.fn((n: number) => {
          limit = n;
          return qb;
        }),
        getCount: jest.fn(async () => eligible().length),
        getRawMany: jest.fn(async () =>
          eligible()
            .slice(0, limit)
            .map((r) => ({ id: r.id })),
        ),
      };
      return qb;
    };
    const repository = {
      createQueryBuilder: jest.fn(makeQb),
      delete: jest.fn(async ({ id }: { id: { _value: string[] } }) => {
        const ids = id._value;
        deletes.push(ids);
        for (const target of ids) {
          const index = table.findIndex((r) => r.id === target);
          if (index >= 0) table.splice(index, 1);
        }
        return { affected: ids.length };
      }),
    };
    const service = new AuditLogRetentionService(
      repository as any,
      { get: (key: string) => config[key] } as any,
    );
    return { service, repository, deletes, whereCalls };
  }

  const aged = (
    days: number,
    n: number,
    metadata?: Record<string, unknown>,
  ): Row => ({
    id: uuidAt(n),
    createdAt: new Date(NOW.getTime() - days * DAY),
    metadata,
  });

  it('does nothing while retention is not configured', async () => {
    const table = [aged(5000, 1)];
    const { service, repository } = setup({}, table);

    await expect(service.purgeExpired({ now: NOW })).resolves.toMatchObject({
      skipped: 'disabled',
      deleted: 0,
    });
    expect(repository.createQueryBuilder).not.toHaveBeenCalled();
    expect(table).toHaveLength(1);
  });

  it('a global legal hold suspends every purge', async () => {
    const table = [aged(500, 1)];
    const { service, repository } = setup(
      { AUDIT_LOG_RETENTION_DAYS: '90', AUDIT_LOG_LEGAL_HOLD: 'true' },
      table,
    );

    await expect(service.purgeExpired({ now: NOW })).resolves.toMatchObject({
      skipped: 'legal_hold',
    });
    expect(repository.delete).not.toHaveBeenCalled();
    expect(table).toHaveLength(1);
  });

  it('purges only entries older than the window and keeps per-entry legal holds', async () => {
    const table = [
      aged(200, 1),
      aged(120, 2),
      aged(91, 3, { legalHold: true }),
      aged(89, 4),
      aged(1, 5),
    ];
    const { service, whereCalls } = setup(
      { AUDIT_LOG_RETENTION_DAYS: '90' },
      table,
    );

    const result = await service.purgeExpired({ now: NOW });

    expect(result).toMatchObject({
      skipped: null,
      deleted: 2,
      cutoff: new Date(NOW.getTime() - 90 * DAY).toISOString(),
    });
    expect(table.map((r) => r.id).sort()).toEqual(
      [uuidAt(3), uuidAt(4), uuidAt(5)].sort(),
    );
    expect(whereCalls).toContain(AUDIT_LOG_NOT_ON_LEGAL_HOLD);
  });

  it('dry-run counts eligible rows without deleting anything', async () => {
    const table = [
      aged(400, 1),
      aged(400, 2, { legalHold: true }),
      aged(10, 3),
    ];
    const { service, repository } = setup(
      { AUDIT_LOG_RETENTION_DAYS: '365', AUDIT_LOG_RETENTION_DRY_RUN: 'true' },
      table,
    );

    await expect(service.purgeExpired({ now: NOW })).resolves.toMatchObject({
      dryRun: true,
      eligible: 1,
      deleted: 0,
    });
    expect(repository.delete).not.toHaveBeenCalled();
    expect(table).toHaveLength(3);
  });

  it('deletes in bounded batches and stops at the batch budget', async () => {
    const table = Array.from({ length: 10 }, (_, i) => aged(400 + i, i + 1));
    const { service, deletes } = setup(
      {
        AUDIT_LOG_RETENTION_DAYS: '30',
        AUDIT_LOG_RETENTION_BATCH_SIZE: '3',
        AUDIT_LOG_RETENTION_MAX_BATCHES: '2',
      },
      table,
    );

    const result = await service.purgeExpired({ now: NOW });

    expect(deletes.map((batch) => batch.length)).toEqual([3, 3]);
    expect(result).toMatchObject({ deleted: 6, batches: 2, truncated: true });
    expect(table).toHaveLength(4);

    const next = await service.purgeExpired({ now: NOW });
    expect(next).toMatchObject({ deleted: 4, truncated: false });
    expect(table).toHaveLength(0);
  });

  it('cannot purge history newer than the minimum retention window', async () => {
    const table = [aged(29, 1), aged(31, 2)];
    const { service } = setup({ AUDIT_LOG_RETENTION_DAYS: '1' }, table);

    await service.purgeExpired({ now: NOW });

    expect(table.map((r) => r.id)).toEqual([uuidAt(1)]);
  });

  it('the scheduled run never throws and never logs query text', async () => {
    const { service, repository } = setup({ AUDIT_LOG_RETENTION_DAYS: '90' }, [
      aged(100, 1),
    ]);
    repository.createQueryBuilder.mockImplementation(() => {
      const error = new Error(
        'relation "audit_logs" ... secret-ish metadata value',
      );
      error.name = 'QueryFailedError';
      throw error;
    });
    const errorSpy = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);

    await expect(service.scheduledPurge()).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('QueryFailedError'),
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret-ish');
  });
});
