/**
 * Guarantees of the isolated-schema PostgreSQL helpers (#2711) and of test
 * cleanup (#2713): parallel suites never see each other's rows, teardown
 * removes every fixture (users, confessions, messages, outbox jobs), teardown
 * still runs when a test throws, and leftovers of interrupted runs are swept.
 *
 *   PG_INTEGRATION=true DB_HOST=... DB_PORT=... DB_USERNAME=... DB_PASSWORD=... \
 *   DB_NAME=... npx jest test/utils/reliability-postgres.pg.spec.ts
 */
import { DataSource } from 'typeorm';
import { AnonymousUser } from '../../src/user/entities/anonymous-user.entity';
import { User } from '../../src/user/entities/user.entity';
import { AnonymousConfession } from '../../src/confession/entities/confession.entity';
import { Message } from '../../src/messages/entities/message.entity';
import { OutboxEvent } from '../../src/common/entities/outbox-event.entity';
import {
  describePostgres,
  createReliabilityDatabase,
  destroyReliabilityDatabase,
  withReliabilityDatabase,
  createTestUser,
  isolatedName,
  sweepOrphans,
  ORPHAN_MAX_AGE_MS,
} from './reliability-postgres';

jest.setTimeout(120000);

const schemaOf = (ds: DataSource) => (ds.options as { schema: string }).schema;

const schemaExists = async (probe: DataSource, schema: string) =>
  (
    await probe.query(
      `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
      [schema],
    )
  ).length === 1;

/** One row of every fixture kind integration tests create. */
async function seedEverything(ds: DataSource) {
  const user = await createTestUser(ds);
  const anon = await ds.getRepository(AnonymousUser).save({});
  const confession = await ds
    .getRepository(AnonymousConfession)
    .save({ message: 'synthetic confession', anonymousUser: anon } as any);
  await ds
    .getRepository(Message)
    .save({ sender: anon, confession, content: 'synthetic message' } as any);
  await ds
    .getRepository(OutboxEvent)
    .save({ type: 'test.cleanup', payload: { synthetic: true } } as any);
  return user;
}

describePostgres('isolated PostgreSQL test schemas (#2711, #2713)', () => {
  let probe: DataSource;

  beforeAll(async () => {
    probe = await createReliabilityDatabase();
  });
  afterAll(() => destroyReliabilityDatabase(probe));

  it('gives parallel suites distinct schemas whose rows never collide', async () => {
    const [a, b] = await Promise.all([
      createReliabilityDatabase(),
      createReliabilityDatabase(),
    ]);
    try {
      expect(schemaOf(a)).not.toBe(schemaOf(b));
      const [userA] = await Promise.all([seedEverything(a), seedEverything(b)]);

      for (const ds of [a, b]) {
        expect(await ds.getRepository(User).count()).toBe(1);
        expect(await ds.getRepository(AnonymousConfession).count()).toBe(1);
        expect(await ds.getRepository(Message).count()).toBe(1);
        expect(await ds.getRepository(OutboxEvent).count()).toBe(1);
      }
      expect(
        await b.getRepository(User).findOneBy({ username: userA.username }),
      ).toBeNull();
      // Nothing lands in the shared public schema, even if it has a user table.
      const [{ reg }] = await a.query(
        `SELECT to_regclass('public."user"') AS reg`,
      );
      if (reg) {
        const leaked = await a.query(
          `SELECT 1 FROM public."user" WHERE username = $1`,
          [userA.username],
        );
        expect(leaked).toHaveLength(0);
      }
    } finally {
      await Promise.all([
        destroyReliabilityDatabase(a),
        destroyReliabilityDatabase(b),
      ]);
    }
    expect(await schemaExists(probe, schemaOf(a))).toBe(false);
    expect(await schemaExists(probe, schemaOf(b))).toBe(false);
  });

  it('removes every fixture on teardown', async () => {
    const ds = await createReliabilityDatabase();
    const schema = schemaOf(ds);
    await seedEverything(ds);
    await destroyReliabilityDatabase(ds);

    expect(ds.isInitialized).toBe(false);
    expect(await schemaExists(probe, schema)).toBe(false);
    const [{ tables }] = await probe.query(
      `SELECT count(*)::int AS tables FROM information_schema.tables WHERE table_schema = $1`,
      [schema],
    );
    expect(tables).toBe(0);
    // Idempotent: a second teardown (e.g. afterAll after a failed beforeAll) is safe.
    await expect(destroyReliabilityDatabase(ds)).resolves.toBeUndefined();
    await expect(
      destroyReliabilityDatabase(undefined),
    ).resolves.toBeUndefined();
  });

  it('cleans up after an assertion failure inside the test body', async () => {
    let schema = '';
    await expect(
      withReliabilityDatabase(async (ds) => {
        schema = schemaOf(ds);
        await seedEverything(ds);
        expect(1).toBe(2);
      }),
    ).rejects.toThrow();
    expect(schema).not.toBe('');
    expect(await schemaExists(probe, schema)).toBe(false);
  });

  it('sweeps only stale leftovers of interrupted runs', async () => {
    const stale = `reliability_${Math.floor((Date.now() - ORPHAN_MAX_AGE_MS) / 1000) - 60}_${'a'.repeat(16)}`;
    const fresh = isolatedName('reliability');
    const foreign = 'reliability_not_ours';
    for (const name of [stale, fresh, foreign]) {
      await probe.query(`CREATE SCHEMA "${name}"`);
      await probe.query(`CREATE TABLE "${name}".fixture (id int)`);
    }
    try {
      const swept = await sweepOrphans(probe);
      expect(swept.schemas).toContain(stale);
      expect(swept.schemas).not.toContain(fresh);
      expect(swept.schemas).not.toContain(foreign);
      expect(swept.schemas).not.toContain(schemaOf(probe));
      expect(await schemaExists(probe, stale)).toBe(false);
      expect(await schemaExists(probe, fresh)).toBe(true);
      expect(await schemaExists(probe, foreign)).toBe(true);
      expect(await schemaExists(probe, schemaOf(probe))).toBe(true);
    } finally {
      for (const name of [stale, fresh, foreign]) {
        await probe.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
      }
    }
  });
});
