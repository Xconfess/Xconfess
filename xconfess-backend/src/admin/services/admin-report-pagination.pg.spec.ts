/**
 * Admin report queue pagination stays consistent while reports change status
 * between page requests (#2537).
 *
 * Contract under test (documented in src/admin/ADMIN_API_DOCUMENTATION.md):
 *  - order is `createdAt DESC, id DESC`; the cursor is the last row's exact
 *    position, so one walk never returns a report twice;
 *  - a report that matches the filter for the whole walk is returned once;
 *  - a report that leaves the filter before its page is read is omitted,
 *    without shifting any other report off a page;
 *  - malformed cursors are rejected instead of restarting at page one.
 *
 * The PostgreSQL suites run when PG_INTEGRATION=true (or in CI with DB_HOST),
 * each in its own throwaway schema.
 */
import { randomUUID } from 'node:crypto';
import * as fc from 'fast-check';
import { BadRequestException, Logger } from '@nestjs/common';
import { DataSource, In, Repository } from 'typeorm';
import {
  AdminService,
  INVALID_REPORT_CURSOR_MESSAGE,
  normalizeReportQueueLimit,
  parseReportQueueCursor,
} from './admin.service';
import { Report, ReportStatus, ReportType } from '../entities/report.entity';
import { AnonymousConfession } from '../../confession/entities/confession.entity';
import { AnonymousUser } from '../../user/entities/anonymous-user.entity';
import { encodeCursor, PAGINATION } from '../../common/pagination';
import { encryptConfession } from '../../utils/confession-encryption';
import {
  createReliabilityDatabase,
  describePostgres,
  destroyReliabilityDatabase,
} from '../../../test/utils/reliability-postgres';

const CONFESSION_TEXT = 'synthetic report-queue fixture body';
const seed = Number(process.env.FC_SEED ?? 2537);

describe('report queue cursor and limit parsing (#2537)', () => {
  const id = '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f';

  it('treats an absent cursor as the first page', () => {
    expect(parseReportQueueCursor(undefined)).toBeUndefined();
    expect(parseReportQueueCursor('')).toBeUndefined();
  });

  it('accepts exact-position cursors and older millisecond cursors', () => {
    expect(
      parseReportQueueCursor(
        encodeCursor({
          id,
          createdAt: '2026-03-01T12:00:04.250Z',
          ts: '2026-03-01 12:00:04.250123',
        }),
      ),
    ).toEqual({
      id,
      createdAt: '2026-03-01T12:00:04.250Z',
      ts: '2026-03-01 12:00:04.250123',
    });
    expect(
      parseReportQueueCursor(
        encodeCursor({ id, createdAt: '2026-03-01T12:00:04.250Z' }),
      ),
    ).toMatchObject({ id, ts: undefined });
    // timestamptz text output carries an offset.
    expect(
      parseReportQueueCursor(
        encodeCursor({ id, ts: '2026-03-01 12:00:04.25+00' }),
      ),
    ).toMatchObject({ ts: '2026-03-01 12:00:04.25+00' });
  });

  it.each([
    ['plaintext', 'not-a-cursor'],
    ['JSON array', Buffer.from('[1,2]').toString('base64')],
    ['missing id', encodeCursor({ createdAt: '2026-01-01' } as never)],
    ['non-uuid id', encodeCursor({ id: '1; DROP TABLE reports', createdAt: '2026-01-01' })],
    ['id only', encodeCursor({ id })],
    ['bad date', encodeCursor({ id, createdAt: 'yesterday' })],
    ['bad ts', encodeCursor({ id, ts: "2026-01-01'; --" })],
  ])('rejects a %s cursor with 400 instead of restarting', (_label, cursor) => {
    let error: unknown;
    try {
      parseReportQueueCursor(cursor);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BadRequestException);
    // The rejection never echoes the token back.
    expect((error as BadRequestException).message).toBe(
      INVALID_REPORT_CURSOR_MESSAGE,
    );
  });

  it('keeps page sizes within bounds so the extra look-ahead row is never clamped away', () => {
    expect(normalizeReportQueueLimit(PAGINATION.MAX_LIMIT)).toBe(
      PAGINATION.MAX_LIMIT,
    );
    expect(normalizeReportQueueLimit(PAGINATION.MAX_LIMIT + 50)).toBe(
      PAGINATION.MAX_LIMIT,
    );
    expect(normalizeReportQueueLimit(1)).toBe(1);
    for (const bad of [0, -3, 2.5, Number.NaN, undefined, 'abc']) {
      expect(normalizeReportQueueLimit(bad)).toBe(PAGINATION.DEFAULT_LIMIT);
    }
  });
});

interface Page {
  data: Report[];
  nextCursor: string | null;
  hasMore: boolean;
  limit: number;
}

describePostgres('admin report queue pagination on PostgreSQL (#2537)', () => {
  let ds: DataSource;
  let reports: Repository<Report>;
  let service: AdminService;
  let confessionId: string;
  let createdAtColumn: string;
  /** Ids of the seeded queue, in the order the API must return them. */
  let expectedOrder: string[];
  const tsById = new Map<string, string>();
  const logged: string[] = [];
  const logSpies: jest.SpyInstance[] = [];

  /**
   * Timestamps chosen to put page boundaries inside groups that only the
   * exact (microsecond) cursor can split correctly:
   *  - 5 reports with an identical timestamp (only `id` orders them);
   *  - 6 reports inside the same millisecond, apart by microseconds
   *    (a millisecond cursor skips the rest of the group);
   *  - 9 reports one second apart.
   */
  const TIMESTAMPS = [
    ...Array.from({ length: 5 }, () => '2026-03-01 12:00:30.500000'),
    ...[900, 800, 700, 600, 500, 400].map(
      (us) => `2026-03-01 12:00:20.250${String(us).padStart(3, '0')}`,
    ),
    ...Array.from(
      { length: 9 },
      (_, i) => `2026-03-01 12:00:${String(10 - i).padStart(2, '0')}.000000`,
    ),
  ];

  const getPage = (opts: {
    status?: ReportStatus;
    type?: ReportType;
    limit: number;
    cursor?: string;
  }): Promise<Page> =>
    service.getReportsCursor(
      opts.status,
      opts.type ?? ReportType.SPAM,
      undefined,
      undefined,
      opts.limit,
      opts.cursor,
    );

  /**
   * Walk the queue to the end. `between` runs after each page and before the
   * next request, which is where another moderator's changes land.
   */
  async function walk(opts: {
    status?: ReportStatus;
    type?: ReportType;
    limit: number;
    between?: (pageIndex: number, page: Page) => Promise<void>;
  }): Promise<{ ids: string[]; pages: Page[] }> {
    const pages: Page[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 500; i++) {
      const page = await getPage({ ...opts, cursor });
      pages.push(page);
      expect(page.data.length).toBeLessThanOrEqual(opts.limit);
      expect(page.hasMore).toBe(page.nextCursor !== null);
      if (!page.nextCursor) break;
      await opts.between?.(i, page);
      cursor = page.nextCursor;
    }
    return { ids: pages.flatMap((p) => p.data.map((r) => r.id)), pages };
  }

  const setStatus = (ids: string[], status: ReportStatus) =>
    ids.length === 0
      ? Promise.resolve()
      : reports.update({ id: In(ids) }, { status }).then(() => undefined);

  const resetStatuses = () =>
    reports
      .createQueryBuilder()
      .update()
      .set({ status: ReportStatus.PENDING })
      .where('type = :type', { type: ReportType.SPAM })
      .execute();

  async function insertReport(
    ts: string,
    type: ReportType = ReportType.SPAM,
  ): Promise<string> {
    const saved = await reports.save({
      confessionId,
      type,
      reason: null,
      status: ReportStatus.PENDING,
    });
    await ds.query(
      `UPDATE "reports" SET "${createdAtColumn}" = $1::timestamp WHERE "id" = $2`,
      [ts, saved.id],
    );
    return saved.id;
  }

  beforeAll(async () => {
    ds = await createReliabilityDatabase();
    reports = ds.getRepository(Report);
    createdAtColumn =
      reports.metadata.findColumnWithPropertyName('createdAt')!.databaseName;

    const author = await ds.getRepository(AnonymousUser).save({});
    const confession = await ds.getRepository(AnonymousConfession).save({
      anonymousUser: author,
      message: encryptConfession(
        CONFESSION_TEXT,
        process.env.CONFESSION_ENCRYPTION_KEY!,
      ),
    });
    confessionId = confession.id;

    const seeded: Array<{ id: string; ts: string }> = [];
    for (const ts of TIMESTAMPS) {
      const id = await insertReport(ts);
      seeded.push({ id, ts });
      tsById.set(id, ts);
    }
    // Independent model of the order: timestamp DESC, then id DESC. Postgres
    // orders uuids bytewise, which matches comparing lowercase hex strings.
    expectedOrder = [...seeded]
      .sort((a, b) =>
        a.ts === b.ts ? (a.id < b.id ? 1 : -1) : a.ts < b.ts ? 1 : -1,
      )
      .map((r) => r.id);

    service = new AdminService(
      reports,
      ds.getRepository(AnonymousConfession),
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      {
        get: (key: string, fallback?: string) =>
          key === 'app.confessionAesKey'
            ? process.env.CONFESSION_ENCRYPTION_KEY
            : fallback,
      } as never,
      null as never,
      null as never,
      null as never,
      null as never,
    );

    for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      logSpies.push(
        jest
          .spyOn(Logger.prototype, method)
          .mockImplementation((...args: unknown[]) => {
            logged.push(args.map(String).join(' '));
          }),
      );
    }
  }, 60_000);

  beforeEach(() => resetStatuses());

  afterAll(async () => {
    logSpies.forEach((spy) => spy.mockRestore());
    await destroyReliabilityDatabase(ds);
  });

  it('walks every report exactly once for every page size, across tied and same-millisecond timestamps', async () => {
    for (let limit = 1; limit <= TIMESTAMPS.length + 1; limit++) {
      const { ids } = await walk({ limit });
      expect({ limit, ids }).toEqual({ limit, ids: expectedOrder });
    }
  });

  it('returns every report once when statuses change between pages and no status filter is set', async () => {
    const { ids } = await walk({
      limit: 4,
      between: async (_pageIndex, page) => {
        const seen = page.data.map((r) => r.id);
        const cursorIndex = expectedOrder.indexOf(seen[seen.length - 1]);
        const unread = expectedOrder.slice(cursorIndex + 1);
        // Resolve a report already read, dismiss the cursor row itself, and
        // resolve two reports that have not been read yet.
        await setStatus([seen[0]], ReportStatus.RESOLVED);
        await setStatus([seen[seen.length - 1]], ReportStatus.DISMISSED);
        await setStatus(unread.slice(0, 2), ReportStatus.RESOLVED);
      },
    });
    expect(ids).toEqual(expectedOrder);
  });

  it('never skips or duplicates pending reports while moderators resolve the queue mid-walk', async () => {
    const leftBeforeRead = new Set<string>();
    const seenSoFar = new Set<string>();

    const { ids, pages } = await walk({
      status: ReportStatus.PENDING,
      limit: 3,
      between: async (_pageIndex, page) => {
        page.data.forEach((r) => seenSoFar.add(r.id));
        const seen = page.data.map((r) => r.id);
        const unread = expectedOrder.filter(
          (id) => !seenSoFar.has(id) && !leftBeforeRead.has(id),
        );

        // Already-read rows, including the cursor row, leave the queue. With
        // offset pagination this shifts unread rows onto earlier pages.
        await setStatus(seen, ReportStatus.RESOLVED);
        // The next unread report is dismissed before its page is read.
        if (unread[0]) {
          await setStatus([unread[0]], ReportStatus.DISMISSED);
          leftBeforeRead.add(unread[0]);
        }
        // A report further ahead moves into review, then back into the queue
        // before it is read: it must still be returned.
        if (unread[2]) {
          await setStatus([unread[2]], ReportStatus.REVIEWING);
          await setStatus([unread[2]], ReportStatus.PENDING);
        }
      },
    });

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expectedOrder.filter((id) => !leftBeforeRead.has(id)));
    expect(leftBeforeRead.size).toBeGreaterThan(0);
    for (const page of pages) {
      for (const report of page.data) {
        expect(report.status).toBe(ReportStatus.PENDING);
      }
    }
  });

  it('keeps the walk going when the report the cursor points at is deleted', async () => {
    const victim = expectedOrder[3];
    let deleted = false;
    const { ids } = await walk({
      limit: 4,
      between: async (_pageIndex, page) => {
        if (!deleted && page.data[page.data.length - 1].id === victim) {
          await reports.delete({ id: victim });
          deleted = true;
        }
      },
    });
    expect(deleted).toBe(true);
    expect(ids).toEqual(expectedOrder);
    // Restore the fixture for later tests.
    await ds.query(
      `INSERT INTO "reports" ("id", "confession_id", "type", "status", "${createdAtColumn}")
       VALUES ($1, $2, 'spam', 'pending', $3::timestamp)`,
      [victim, confessionId, tsById.get(victim)],
    );
  });

  it('does not return reports created mid-walk, which sort ahead of the cursor', async () => {
    const created: string[] = [];
    const { ids } = await walk({
      status: ReportStatus.PENDING,
      limit: 5,
      between: async () => {
        created.push(await insertReport('2026-03-01 13:00:00.000000'));
      },
    });
    expect(ids).toEqual(expectedOrder);
    expect(ids.some((id) => created.includes(id))).toBe(false);

    // The next walk from the first page picks them up, newest first.
    const next = await walk({ status: ReportStatus.PENDING, limit: 50 });
    expect(next.ids.slice(0, created.length).sort()).toEqual([...created].sort());
    await reports.delete({ id: In(created) });
  });

  it('holds the walk invariants under generated status changes between pages', async () => {
    const statuses = Object.values(ReportStatus);
    const step = fc.array(
      fc.record({
        index: fc.integer({ min: 0, max: TIMESTAMPS.length - 1 }),
        status: fc.constantFrom(...statuses),
      }),
      { maxLength: 6 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.array(step, { minLength: 1, maxLength: 25 }),
        async (limit, plan) => {
          await resetStatuses();
          // Ids whose status left PENDING at any point during the walk.
          const everLeft = new Set<string>();

          const { ids, pages } = await walk({
            status: ReportStatus.PENDING,
            limit,
            between: async (pageIndex) => {
              for (const change of plan[pageIndex % plan.length]) {
                const id = expectedOrder[change.index];
                await setStatus([id], change.status);
                if (change.status !== ReportStatus.PENDING) everLeft.add(id);
              }
            },
          });

          // 1. No report is returned twice.
          expect(new Set(ids).size).toBe(ids.length);
          // 2. Pages follow the global order.
          const positions = ids.map((id) => expectedOrder.indexOf(id));
          expect(positions).toEqual([...positions].sort((a, b) => a - b));
          // 3. Every report still matched the filter when its page was read.
          pages.forEach((page) =>
            page.data.forEach((r) => expect(r.status).toBe(ReportStatus.PENDING)),
          );
          // 4. A report that stayed pending for the whole walk is never skipped.
          const stayedPending = expectedOrder.filter((id) => !everLeft.has(id));
          expect(stayedPending.filter((id) => !ids.includes(id))).toEqual([]);
        },
      ),
      { seed, numRuns: 25 },
    );
  }, 120_000);

  it('reports hasMore at the maximum page size instead of ending the queue early', async () => {
    const extra = PAGINATION.MAX_LIMIT + 5;
    await ds.query(
      `INSERT INTO "reports" ("confession_id", "type", "status", "${createdAtColumn}")
       SELECT $1, 'copyright', 'pending', timestamp '2026-02-01 00:00:00' + n * interval '1 microsecond'
       FROM generate_series(1, $2) AS n`,
      [confessionId, extra],
    );
    try {
      const { ids, pages } = await walk({
        type: ReportType.COPYRIGHT,
        limit: PAGINATION.MAX_LIMIT,
      });
      expect(pages[0].data).toHaveLength(PAGINATION.MAX_LIMIT);
      expect(pages[0].hasMore).toBe(true);
      expect(pages[0].limit).toBe(PAGINATION.MAX_LIMIT);
      expect(new Set(ids).size).toBe(extra);
    } finally {
      await reports.delete({ type: ReportType.COPYRIGHT });
    }
  });

  it('still accepts cursors issued before exact timestamps were added', async () => {
    // A report on a whole second, so a millisecond cursor is exact for it.
    const anchorIndex = expectedOrder.length - 5;
    const anchor = await reports.findOneByOrFail({ id: expectedOrder[anchorIndex] });
    const legacy = encodeCursor({
      id: anchor.id,
      createdAt: anchor.createdAt.toISOString(),
    });
    const page = await getPage({ limit: 50, cursor: legacy });
    expect(page.data.map((r) => r.id)).toEqual(
      expectedOrder.slice(anchorIndex + 1),
    );
  });

  it('rejects a malformed cursor instead of serving the first page again', async () => {
    await expect(
      getPage({ limit: 5, cursor: encodeCursor({ id: randomUUID() }) }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      getPage({ limit: 5, cursor: 'garbage' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('issues cursors and logs that carry no confession text', async () => {
    const { pages } = await walk({ limit: 4 });
    // The response itself decrypts the confession for moderators...
    expect(pages[0].data[0].confession.message).toBe(CONFESSION_TEXT);
    // ...but cursors only carry a position.
    for (const page of pages.filter((p) => p.nextCursor)) {
      const decoded = JSON.parse(
        Buffer.from(page.nextCursor!, 'base64').toString('utf8'),
      );
      expect(Object.keys(decoded).sort()).toEqual(['createdAt', 'id', 'ts']);
    }
    const ciphertext = (
      await ds.getRepository(AnonymousConfession).findOneByOrFail({ id: confessionId })
    ).message;
    for (const line of logged) {
      expect(line).not.toContain(CONFESSION_TEXT);
      expect(line).not.toContain(ciphertext);
    }
  });
});
