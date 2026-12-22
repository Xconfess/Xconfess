/**
 * Parallel application startup while migrations are pending (#2539).
 *
 * Each "instance" is its own DataSource (own connection pool), started at
 * the same time as the others against one disposable database, the same way
 * several app processes boot during a deploy. Each scenario gets its own
 * database because advisory locks are per-database.
 *
 * Runs when PG_INTEGRATION=true, or in CI when DB_HOST is set.
 */
import { randomUUID } from 'node:crypto';
import { DataSource, DataSourceOptions, MigrationInterface, QueryRunner } from 'typeorm';
import {
  createMigrationLockedDataSourceFactory,
  MIGRATION_LOCK_KEY,
  MigrationLockTimeoutError,
  MigrationRunError,
} from './migration-lock';

const shouldRun =
  process.env.PG_INTEGRATION === 'true' ||
  (process.env.CI === 'true' && Boolean(process.env.DB_HOST));
const describePostgres = shouldRun ? describe : describe.skip;

const SENSITIVE = 'sensitive-row-value@example.com';

/* ---------------------------- fixture migrations ---------------------------- */

/** Slow, non-idempotent, and records which backend ran it. */
class CreateLockWidgets1700000000101 implements MigrationInterface {
  name = 'CreateLockWidgets1700000000101';
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE TABLE "lock_runs" ("migration" text NOT NULL, "pid" int NOT NULL)');
    await queryRunner.query('SELECT pg_sleep(0.5)');
    await queryRunner.query('CREATE TABLE "lock_widgets" ("id" serial PRIMARY KEY, "name" text NOT NULL)');
    await queryRunner.query(`INSERT INTO "lock_widgets" ("name") VALUES ('seed')`);
    await queryRunner.query(
      `INSERT INTO "lock_runs" VALUES ('${this.name}', pg_backend_pid())`,
    );
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE "lock_widgets"');
    await queryRunner.query('DROP TABLE "lock_runs"');
  }
}

class AddLockWidgetColor1700000000102 implements MigrationInterface {
  name = 'AddLockWidgetColor1700000000102';
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "lock_widgets" ADD COLUMN "color" text');
    await queryRunner.query(`INSERT INTO "lock_runs" VALUES ('${this.name}', pg_backend_pid())`);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "lock_widgets" DROP COLUMN "color"');
  }
}

/** Fails on existing data whose values must never reach diagnostics. */
class AddUniqueLockEmail1700000000103 implements MigrationInterface {
  name = 'AddUniqueLockEmail1700000000103';
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE TABLE "lock_people" ("email" text NOT NULL)');
    await queryRunner.query(
      `INSERT INTO "lock_people" VALUES ('${SENSITIVE}'), ('${SENSITIVE}')`,
    );
    await queryRunner.query('CREATE UNIQUE INDEX "uq_lock_people_email" ON "lock_people" ("email")');
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE "lock_people"');
  }
}

/* -------- control: what TypeORM's own unlocked migrationsRun does -------- */

let barrierArrivals = 0;
const BARRIER_SIZE = 3;

/** Holds every instance inside its migration until all have read the history. */
class BarrierCreateTable1700000000201 implements MigrationInterface {
  name = 'BarrierCreateTable1700000000201';
  async up(queryRunner: QueryRunner): Promise<void> {
    barrierArrivals += 1;
    const deadline = Date.now() + 5_000;
    while (barrierArrivals < BARRIER_SIZE && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await queryRunner.query('CREATE TABLE "race_widgets" ("id" serial PRIMARY KEY)');
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE "race_widgets"');
  }
}

/* --------------------------------- helpers --------------------------------- */

function connectionOptions(database: string) {
  return {
    type: 'postgres' as const,
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USERNAME ?? 'postgres',
    password: process.env.DB_PASSWORD ?? 'postgres',
    database,
    entities: [],
    synchronize: false,
  };
}

function recordingLogger() {
  const lines: string[] = [];
  return {
    lines,
    log: (message: string) => lines.push(message),
    warn: (message: string) => lines.push(message),
    error: (message: string) => lines.push(message),
  };
}

describePostgres('migration lock during parallel startup (PostgreSQL)', () => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10);
  const databases: string[] = [];
  const open: DataSource[] = [];
  let admin: DataSource;

  async function freshDatabase(label: string): Promise<string> {
    const name = `xconfess_lock_${label}_${suffix}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    databases.push(name);
    return name;
  }

  async function inspector(database: string): Promise<DataSource> {
    const ds = new DataSource(connectionOptions(database));
    await ds.initialize();
    open.push(ds);
    return ds;
  }

  /** Boot one app instance the way AppModule does. */
  async function bootInstance(
    database: string,
    migrations: Array<new () => MigrationInterface>,
    opts: { timeoutMs?: number; logger?: ReturnType<typeof recordingLogger> } = {},
  ): Promise<DataSource> {
    const factory = createMigrationLockedDataSourceFactory({
      timeoutMs: opts.timeoutMs ?? 30_000,
      logger: opts.logger ?? recordingLogger(),
    });
    const ds = await factory({
      ...connectionOptions(database),
      migrations,
      migrationsRun: true,
    } as DataSourceOptions);
    open.push(ds);
    return ds;
  }

  beforeAll(async () => {
    admin = new DataSource(connectionOptions(process.env.DB_NAME ?? 'postgres'));
    await admin.initialize();
  });

  afterAll(async () => {
    await Promise.all(open.filter((ds) => ds.isInitialized).map((ds) => ds.destroy().catch(() => undefined)));
    for (const name of databases) {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
    await admin?.destroy();
  });

  it('control: without the lock, instances booting together collide on pending migrations', async () => {
    const database = await freshDatabase('control');
    // Deployed databases already have the migrations table; create it so the
    // race below is about the pending migration itself.
    const setup = new DataSource({ ...connectionOptions(database), migrations: [] });
    await setup.initialize();
    await setup.runMigrations();
    await setup.destroy();
    barrierArrivals = 0;
    const instances = await Promise.all(
      Array.from({ length: BARRIER_SIZE }, async () => {
        const ds = new DataSource({ ...connectionOptions(database), migrations: [BarrierCreateTable1700000000201] });
        await ds.initialize();
        open.push(ds);
        return ds;
      }),
    );

    // TypeORM's own migrationsRun path: no lock.
    const results = await Promise.allSettled(
      instances.map((ds) => ds.runMigrations({ transaction: 'all' })),
    );

    // Every instance saw the migration as pending and started running it...
    expect(barrierArrivals).toBe(BARRIER_SIZE);
    // ...so all but one failed to boot on the non-idempotent DDL.
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(BARRIER_SIZE - 1);
  }, 60_000);

  it('applies pending migrations exactly once when several instances boot at once', async () => {
    const database = await freshDatabase('parallel');
    const migrations = [CreateLockWidgets1700000000101, AddLockWidgetColor1700000000102];
    const loggers = Array.from({ length: 4 }, () => recordingLogger());

    const results = await Promise.allSettled(
      loggers.map((logger) => bootInstance(database, migrations, { logger })),
    );

    // Every instance boots.
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);

    const db = await inspector(database);
    // Each migration is recorded once, in order.
    expect(await db.query('SELECT "name" FROM "migrations" ORDER BY "id"')).toEqual([
      { name: 'CreateLockWidgets1700000000101' },
      { name: 'AddLockWidgetColor1700000000102' },
    ]);
    // Each migration body ran once, both in the same backend (one instance).
    const runs: Array<{ migration: string; pid: number }> = await db.query('SELECT * FROM "lock_runs"');
    expect(runs.map((r) => r.migration).sort()).toEqual([
      'AddLockWidgetColor1700000000102',
      'CreateLockWidgets1700000000101',
    ]);
    expect(new Set(runs.map((r) => r.pid)).size).toBe(1);
    // Schema and data are consistent: one seed row, the added column exists.
    expect(await db.query('SELECT "name", "color" FROM "lock_widgets"')).toEqual([{ name: 'seed', color: null }]);

    // One instance applied both; the others waited, then found nothing pending.
    const summaries = loggers.map((l) => l.lines.find((line) => line.startsWith('migration_run_complete')));
    expect(summaries.filter((line) => line?.includes('applied=2'))).toHaveLength(1);
    expect(summaries.filter((line) => line === 'migration_run_complete applied=0')).toHaveLength(3);
    expect(loggers.some((l) => l.lines.some((line) => line.startsWith('migration_lock_waiting')))).toBe(true);

    // The lock is free again.
    const [{ locked }] = await db.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [MIGRATION_LOCK_KEY.toString()]);
    expect(locked).toBe(true);
    await db.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_LOCK_KEY.toString()]);
  }, 60_000);

  it('leaves the schema untouched and reports actionable, secret-free diagnostics when a migration fails', async () => {
    const database = await freshDatabase('failure');
    const loggers = Array.from({ length: 3 }, () => recordingLogger());
    const consoleLines: string[] = [];
    const consoleSpy = jest
      .spyOn(console, 'log')
      .mockImplementation((...args: unknown[]) => void consoleLines.push(args.join(' ')));

    const results = await Promise.allSettled(
      loggers.map((logger) =>
        bootInstance(database, [CreateLockWidgets1700000000101, AddUniqueLockEmail1700000000103], { logger }),
      ),
    );

    // Every instance fails the same deterministic way; none half-applies.
    for (const result of results) {
      expect(result.status).toBe('rejected');
      const error = (result as PromiseRejectedResult).reason as MigrationRunError;
      expect(error).toBeInstanceOf(MigrationRunError);
      expect(error.diagnostics).toMatchObject({
        failedMigration: 'AddUniqueLockEmail1700000000103',
        sqlState: '23505',
        table: 'lock_people',
        constraint: 'uq_lock_people_email',
        pending: ['CreateLockWidgets1700000000101', 'AddUniqueLockEmail1700000000103'],
      });
      expect(error.message).toContain('Deduplicate the data');
      expect(error.message).toContain('the schema is unchanged');
    }
    consoleSpy.mockRestore();
    // TypeORM's raw "Migration ... failed, error: <driver message>" is suppressed.
    expect(consoleLines.filter((line) => line.includes('failed, error:'))).toEqual([]);
    const everything = [
      ...consoleLines,
      ...loggers.flatMap((l) => l.lines),
      ...results.map((r) => String((r as PromiseRejectedResult).reason?.message)),
    ].join('\n');
    expect(everything).not.toContain(SENSITIVE);
    expect(everything).not.toContain(process.env.DB_PASSWORD ?? 'postgres-password');

    // transaction: 'all' rolled the whole batch back.
    const db = await inspector(database);
    expect(await db.query('SELECT "name" FROM "migrations"')).toEqual([]);
    expect(
      await db.query(`SELECT to_regclass('lock_widgets') AS widgets, to_regclass('lock_people') AS people`),
    ).toEqual([{ widgets: null, people: null }]);

    // Failing instances released the lock.
    const [{ locked }] = await db.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [MIGRATION_LOCK_KEY.toString()]);
    expect(locked).toBe(true);
    await db.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_LOCK_KEY.toString()]);
  }, 60_000);

  it('continues as soon as a crashed lock holder disconnects', async () => {
    const database = await freshDatabase('crash');
    const holder = new DataSource(connectionOptions(database));
    await holder.initialize();
    const holderRunner = holder.createQueryRunner();
    await holderRunner.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY.toString()]);

    const started = Date.now();
    const booting = bootInstance(database, [CreateLockWidgets1700000000101]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    // The holder "crashes": its session ends without unlocking.
    await holder.destroy();

    await expect(booting).resolves.toBeInstanceOf(DataSource);
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    const db = await inspector(database);
    expect(await db.query('SELECT "name" FROM "migrations"')).toEqual([
      { name: 'CreateLockWidgets1700000000101' },
    ]);
  }, 60_000);

  it('times out with the holder backend instead of waiting forever', async () => {
    const database = await freshDatabase('timeout');
    const holder = await inspector(database);
    const holderRunner = holder.createQueryRunner();
    await holderRunner.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY.toString()]);
    const [{ pid }] = await holderRunner.query('SELECT pg_backend_pid() AS pid');

    const error = await bootInstance(database, [CreateLockWidgets1700000000101], { timeoutMs: 600 }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(MigrationLockTimeoutError);
    expect((error as MigrationLockTimeoutError).holder?.pid).toBe(pid);
    expect((error as Error).message).toContain(`holderPid=${pid}`);
    expect(await holder.query(`SELECT to_regclass('migrations') AS t`)).toEqual([{ t: null }]);
    await holderRunner.release();
  }, 60_000);

  it('baselines a pre-synchronized database once when Render prestart runs on several instances', async () => {
    const database = await freshDatabase('prestart');
    const db = await inspector(database);
    await db.query('CREATE TABLE "user" ("id" serial PRIMARY KEY)');
    await db.query('CREATE TABLE "anonymous_confessions" ("id" uuid PRIMARY KEY)');

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { baselineExistingSchema } = require('../../../scripts/render-prestart.js');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Client } = require('pg');
    const migrations = Array.from({ length: 5 }, (_, i) => ({
      name: `Baseline${1700000000300 + i}`,
      timestamp: 1700000000300 + i,
    }));
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const clients = Array.from({ length: 3 }, () => new Client(connectionOptions(database)));
    try {
      await Promise.all(clients.map((client) => client.connect()));
      const outcomes: Array<{ action: string; inserted: number }> = await Promise.all(
        clients.map((client) =>
          baselineExistingSchema(client, migrations, { baselineEnabled: true, migrationsRunEnabled: true }),
        ),
      );
      expect(outcomes.map((o) => o.inserted).sort()).toEqual([0, 0, 5]);
    } finally {
      log.mockRestore();
      await Promise.all(clients.map((client) => client.end().catch(() => undefined)));
    }
    const [{ rows, names }] = await db.query(
      'SELECT COUNT(*)::int AS rows, COUNT(DISTINCT "name")::int AS names FROM "migrations"',
    );
    expect({ rows, names }).toEqual({ rows: 5, names: 5 });
  }, 60_000);
});
