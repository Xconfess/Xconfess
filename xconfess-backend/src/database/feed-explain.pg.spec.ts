/**
 * Query-plan regression checks for the feed endpoints (#2542). They confirm that the feed keyset
 * index and the comment-count index can serve the filter and order combinations the feed uses.
 * Planner choice depends on table size, so sequential scans are disabled for the session: the test
 * asserts the index is usable, not that it is cheaper on this data.
 *
 * Opt-in, and drops and re-syncs the target schema, so use a throwaway database:
 *   PG_INTEGRATION=true DB_HOST=... DB_PORT=... DB_USERNAME=... DB_PASSWORD=... DB_NAME=... \
 *   npx jest src/database/feed-explain.pg.spec.ts
 */
import { DataSource, QueryRunner } from 'typeorm';
import { AddFeedKeysetIndexes20260923000001 } from '../migrations/20260923000001-add-feed-keyset-indexes';

jest.setTimeout(120000);

const describePg = process.env.PG_INTEGRATION === 'true' ? describe : describe.skip;

describePg('feed query plans use the feed indexes (#2542)', () => {
  let ds: DataSource;
  let qr: QueryRunner;

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      username: process.env.DB_USERNAME,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      entities: [__dirname + '/../**/*.entity.ts'],
      synchronize: true,
      dropSchema: true,
    });
    await ds.initialize();
    qr = ds.createQueryRunner();
    await new AddFeedKeysetIndexes20260923000001().up(qr);
  });

  afterAll(async () => {
    await qr?.release();
    await ds?.destroy();
  });

  /** Returns the plan as one string, with sequential scans disabled on the same connection. */
  async function planOf(sql: string, params: unknown[] = []): Promise<string> {
    await qr.query('SET enable_seqscan = off');
    try {
      const rows: { 'QUERY PLAN': string }[] = await qr.query(`EXPLAIN ${sql}`, params);
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    } finally {
      await qr.query('RESET enable_seqscan');
    }
  }

  it('NEWEST feed: live rows ordered by (created_at, id) use idx_confessions_feed_keyset', async () => {
    const plan = await planOf(
      `SELECT "id" FROM "anonymous_confessions"
       WHERE "isDeleted" = false AND "is_hidden" = false
       ORDER BY "created_at" DESC, "id" DESC
       LIMIT 20`,
    );
    expect(plan).toContain('idx_confessions_feed_keyset');
  });

  it('MOST_DISCUSSED feed: per-confession active comment count uses idx_comments_confession_active', async () => {
    const plan = await planOf(
      `SELECT COUNT(*) FROM "comments"
       WHERE "confessionId" = $1 AND "isDeleted" = false`,
      ['00000000-0000-0000-0000-000000000000'],
    );
    expect(plan).toContain('idx_comments_confession_active');
  });
});
