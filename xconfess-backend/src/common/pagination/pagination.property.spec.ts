/**
 * Property-based checks for pagination boundary inputs (#2714): generated
 * limits, pages and cursors are rejected safely, and keyset pagination returns
 * every row exactly once, in feed order.
 *
 * Deterministic by default. Reproduce a failure with the seed/path fast-check
 * prints: FC_SEED=<seed> FC_PATH=<path> npx jest pagination.property
 */
import * as fc from 'fast-check';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PAGINATION } from './pagination.constants';
import { PaginationDto } from './pagination.dto';
import { CursorPaginationDto } from './cursor-pagination.dto';
import { decodeCursor } from './cursor.util';
import {
  CURSOR_TTL_MS,
  MAX_CURSOR_LENGTH,
  decodeSignedCursor,
  encodeSignedCursor,
} from './signed-cursor';
import {
  FeedCursorPosition,
  applyNewestFeedOrder,
  encodeFeedCursor,
  toFeedCursorPosition,
} from './feed-ordering';

const seed = Number(process.env.FC_SEED ?? 2714);
const replay = process.env.FC_PATH ? { path: process.env.FC_PATH } : {};
const params = { seed, numRuns: 200, ...replay };

const errorsFor = (dto: new () => object, query: Record<string, unknown>) =>
  validateSync(plainToInstance(dto, query) as object).map((e) => e.property);

/** Values a query string could carry that are NOT an integer in [min, max]. */
const outOfRange = (min: number, max: number) =>
  fc.oneof(
    fc.integer({ max: min - 1 }),
    fc.integer({ min: max + 1 }),
    fc.constantFrom(
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      Number.MAX_VALUE,
      -Number.MAX_VALUE,
      Infinity,
      -Infinity,
      NaN,
      -0,
    ),
    fc
      .double({ min: min - 10, max: max + 10, noNaN: true })
      .filter((n) => !Number.isInteger(n)),
    fc.string().filter((s) => {
      const n = Number(s);
      return !(Number.isInteger(n) && n >= min && n <= max);
    }),
    fc.constantFrom(
      '',
      ' ',
      'NaN',
      'Infinity',
      '1e309',
      '10invalid',
      'null',
      '[]',
    ),
  );

describe('pagination property tests (#2714)', () => {
  describe.each([
    ['page', PaginationDto, PAGINATION.MIN_PAGE, PAGINATION.MAX_PAGE],
    ['limit', PaginationDto, PAGINATION.MIN_LIMIT, PAGINATION.MAX_LIMIT],
    ['limit', CursorPaginationDto, PAGINATION.MIN_LIMIT, PAGINATION.MAX_LIMIT],
  ] as const)('%s on %p', (field, dto, min, max) => {
    it('rejects every value outside the integer range', () => {
      fc.assert(
        fc.property(outOfRange(min, max), (value) => {
          expect(errorsFor(dto, { [field]: value })).toContain(field);
        }),
        params,
      );
    });

    it('accepts every in-range integer, as a number or a query string', () => {
      fc.assert(
        fc.property(fc.integer({ min, max }), fc.boolean(), (n, asString) => {
          const query = { [field]: asString ? String(n) : n };
          expect(errorsFor(dto, query)).toEqual([]);
          expect((plainToInstance(dto, query) as any)[field]).toBe(n);
        }),
        params,
      );
    });
  });

  describe('unsigned cursors (CursorPaginationDto)', () => {
    it('never throws and rejects arbitrary strings that are not position cursors', () => {
      fc.assert(
        fc.property(
          fc.oneof(
            fc.string({ minLength: 1 }),
            fc.base64String({ minLength: 1 }),
          ),
          (cursor) => {
            const decoded = decodeCursor<any>(cursor);
            const looksValid =
              !!decoded &&
              (typeof decoded.id === 'string' ||
                typeof decoded.id === 'number');
            if (!looksValid) {
              expect(errorsFor(CursorPaginationDto, { cursor })).toContain(
                'cursor',
              );
            }
          },
        ),
        params,
      );
    });

    it('rejects well-formed JSON cursors missing an id or a parseable position', () => {
      const badPayload = fc.oneof(
        fc.record({
          created_at: fc
            .date({ noInvalidDate: true })
            .map((d) => d.toISOString()),
        }),
        fc.record({
          id: fc.oneof(fc.boolean(), fc.constant(null), fc.object()),
          created_at: fc.constant(new Date(0).toISOString()),
        }),
        fc.record({
          id: fc.uuid(),
          created_at: fc
            .string()
            .filter((s) => !Number.isFinite(Date.parse(s))),
        }),
        fc.record({
          id: fc.uuid(),
          offset: fc.oneof(
            fc.integer({ max: -1 }),
            fc.double().filter((n) => !Number.isInteger(n)),
          ),
        }),
      );
      fc.assert(
        fc.property(badPayload, (payload) => {
          const cursor = Buffer.from(JSON.stringify(payload)).toString(
            'base64',
          );
          expect(errorsFor(CursorPaginationDto, { cursor })).toContain(
            'cursor',
          );
        }),
        params,
      );
    });

    it('rejects oversized cursors even when they would decode', () => {
      fc.assert(
        fc.property(
          fc.integer({ min: MAX_CURSOR_LENGTH, max: 64 * 1024 }),
          (size) => {
            const position = {
              id: 'x'.repeat(size),
              created_at: new Date(0).toISOString(),
            };
            const cursor = Buffer.from(JSON.stringify(position)).toString(
              'base64',
            );
            expect(errorsFor(CursorPaginationDto, { cursor })).toContain(
              'cursor',
            );
          },
        ),
        { ...params, numRuns: 20 },
      );
    });
  });

  describe('signed cursors', () => {
    const position = fc.record({
      id: fc.uuid(),
      created_at: fc.date({ noInvalidDate: true }).map((d) => d.toISOString()),
    });
    const now = Date.UTC(2026, 0, 1);

    it('round-trips only for the same feed context and before expiry', () => {
      fc.assert(
        fc.property(position, fc.string(), fc.string(), (p, ctx, other) => {
          const cursor = encodeSignedCursor(p, ctx, now);
          expect(decodeSignedCursor(cursor, ctx, now)).toEqual(p);
          expect(
            decodeSignedCursor(cursor, ctx, now + CURSOR_TTL_MS),
          ).toBeUndefined();
          if (other !== ctx)
            expect(decodeSignedCursor(cursor, other, now)).toBeUndefined();
        }),
        params,
      );
    });

    it('never accepts a tampered cursor as a different position', () => {
      fc.assert(
        fc.property(
          position,
          fc.nat(),
          fc.string({ minLength: 1, maxLength: 1 }),
          (p, at, ch) => {
            const cursor = encodeSignedCursor(p, 'feed', now);
            const i = at % cursor.length;
            const tampered = cursor.slice(0, i) + ch + cursor.slice(i + 1);
            const decoded = decodeSignedCursor(tampered, 'feed', now);
            // Changing only base64 padding bits can leave the bytes identical.
            if (decoded !== undefined) expect(decoded).toEqual(p);
          },
        ),
        params,
      );
    });

    it('never throws on arbitrary or oversized input', () => {
      fc.assert(
        fc.property(
          fc.oneof(
            fc.string(),
            fc.string({
              minLength: MAX_CURSOR_LENGTH + 1,
              maxLength: 4 * MAX_CURSOR_LENGTH,
            }),
          ),
          (cursor) => {
            expect(decodeSignedCursor(cursor, 'feed', now)).toBeUndefined();
          },
        ),
        params,
      );
    });
  });

  describe('keyset feed pagination', () => {
    // Few distinct timestamps force many created_at ties, the case the id tiebreaker exists for.
    const rows = fc.uniqueArray(
      fc.record({
        id: fc.uuid(),
        created_at: fc
          .integer({ min: 0, max: 5 })
          .map((s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s, 123))),
      }),
      { selector: (r) => r.id, maxLength: 60 },
    );

    /** Mirrors ORDER BY created_at DESC, id DESC and the (created_at, id) < cursor predicate. */
    const compareDesc = (a: FeedCursorPosition, b: FeedCursorPosition) =>
      Date.parse(b.created_at) - Date.parse(a.created_at) ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

    it('uses created_at DESC, id DESC as the canonical order', () => {
      const calls: string[] = [];
      applyNewestFeedOrder({
        orderBy: (c: string, d?: string) => calls.push(`${c} ${d}`),
        addOrderBy: (c: string, d?: string) => calls.push(`${c} ${d}`),
      });
      expect(calls).toEqual([
        'confession.created_at DESC',
        'confession.id DESC',
      ]);
    });

    it('returns every row exactly once, in order, for any page size', () => {
      fc.assert(
        fc.property(
          rows,
          fc.integer({ min: PAGINATION.MIN_LIMIT, max: PAGINATION.MAX_LIMIT }),
          (data, limit) => {
            const table = data.map(toFeedCursorPosition);
            const expected = [...table].sort(compareDesc);
            const seen: FeedCursorPosition[] = [];
            let cursor: string | undefined;

            for (let guard = 0; guard <= table.length + 1; guard++) {
              const after = cursor
                ? decodeCursor<FeedCursorPosition>(cursor)
                : undefined;
              const page = table
                .filter((r) => !after || compareDesc(after, r) < 0)
                .sort(compareDesc)
                .slice(0, limit);
              seen.push(...page);
              if (page.length < limit) break;
              cursor = encodeFeedCursor(page[page.length - 1]);
            }

            expect(new Set(seen.map((r) => r.id)).size).toBe(seen.length);
            expect(seen).toEqual(expected);
          },
        ),
        params,
      );
    });
  });
});
