import { DataSource, MigrationInterface, QueryRunner } from 'typeorm';
import {
  describeMigrationFailure,
  formatMigrationFailure,
  hintForSqlState,
  MIGRATION_LOCK_KEY,
  MigrationLockTimeoutError,
  MigrationRunError,
  runMigrationsWithLock,
  shouldRetryDataSourceError,
} from './migration-lock';

// A unique-violation error shaped like TypeORM's QueryFailedError wrapping pg.
// The message and detail quote row values; none of it may reach diagnostics.
function uniqueViolation(): Error {
  const error = new Error(
    'duplicate key value violates unique constraint "uq_users_email"',
  ) as Error & Record<string, unknown>;
  error.driverError = {
    code: '23505',
    table: 'users',
    constraint: 'uq_users_email',
    detail: 'Key (email)=(person@example.com) already exists.',
    message: 'duplicate key value violates unique constraint "uq_users_email"',
  };
  error.query = "INSERT INTO users VALUES ('person@example.com', 'confession text')";
  return error;
}

class FakeLockRunner {
  calls: string[] = [];
  released = false;
  constructor(
    private readonly lockResults: boolean[],
    private readonly holderPid = 4242,
  ) {}
  async connect() {}
  async release() {
    this.released = true;
    this.calls.push('release');
  }
  async query(sql: string): Promise<unknown> {
    if (sql.includes('pg_try_advisory_lock')) {
      const locked = this.lockResults.length > 1 ? this.lockResults.shift()! : this.lockResults[0];
      this.calls.push(locked ? 'lock:acquired' : 'lock:busy');
      return [{ locked }];
    }
    if (sql.includes('pg_advisory_unlock')) {
      this.calls.push('unlock');
      return [{ pg_advisory_unlock: true }];
    }
    if (sql.includes('pg_locks')) {
      return [{ pid: this.holderPid, application_name: 'xconfess-backend', state: 'active', held_for_seconds: 12, query: 'SELECT secret' }];
    }
    throw new Error(`unexpected query: ${sql}`);
  }
}

function migration(name: string, up: () => Promise<void> = async () => undefined): MigrationInterface {
  return { name, up: jest.fn(up), down: jest.fn(async () => undefined) };
}

function fakeDataSource(opts: {
  runner: FakeLockRunner;
  migrations: MigrationInterface[];
  executed?: string[];
  events: string[];
  typeormLog?: string[];
}): DataSource {
  const logger = {
    logMigration: (message: string) => opts.typeormLog?.push(message),
  };
  return {
    options: {},
    logger,
    migrations: opts.migrations,
    createQueryRunner: () => opts.runner as unknown as QueryRunner,
    query: async (sql: string) => {
      opts.events.push('read-history');
      if (sql.includes('to_regclass')) return [{ exists: true }];
      return (opts.executed ?? []).map((name) => ({ name }));
    },
    runMigrations: async () => {
      opts.events.push('run');
      const applied: Array<{ name: string }> = [];
      for (const m of opts.migrations) {
        if ((opts.executed ?? []).includes(m.name!)) continue;
        try {
          await m.up({} as QueryRunner);
        } catch (error) {
          // What TypeORM's MigrationExecutor does on failure.
          logger.logMigration(`Migration "${m.name}" failed, error: ${(error as Error).message}`);
          throw error;
        }
        logger.logMigration(`Migration ${m.name} has been executed successfully.`);
        applied.push({ name: m.name! });
      }
      return applied;
    },
  } as unknown as DataSource;
}

const silentLogger = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });

describe('runMigrationsWithLock (#2539)', () => {
  it('holds the lock around reading the history and running migrations, then releases it', async () => {
    const events: string[] = [];
    const runner = new FakeLockRunner([true]);
    const ds = fakeDataSource({
      runner,
      migrations: [migration('First1700000000001'), migration('Second1700000000002')],
      executed: ['First1700000000001'],
      events,
    });

    const result = await runMigrationsWithLock(ds, { logger: silentLogger() });

    expect(result.applied).toEqual(['Second1700000000002']);
    expect(runner.calls).toEqual(['lock:acquired', 'unlock', 'release']);
    expect(events).toEqual(['read-history', 'read-history', 'run']);
    // The wrapped up() is restored afterwards.
    expect(jest.isMockFunction(ds.migrations[1].up)).toBe(true);
  });

  it('waits while another process holds the lock and reports who holds it', async () => {
    const logger = silentLogger();
    const runner = new FakeLockRunner([false, false, true]);
    const ds = fakeDataSource({ runner, migrations: [], events: [] });

    const result = await runMigrationsWithLock(ds, { logger, timeoutMs: 5_000 });

    expect(runner.calls.slice(0, 3)).toEqual(['lock:busy', 'lock:busy', 'lock:acquired']);
    expect(result.waitedMs).toBeGreaterThan(0);
    expect(logger.log).toHaveBeenCalledWith(
      expect.stringMatching(/^migration_lock_waiting waitedMs=\d+ holderPid=4242 holderApp=xconfess-backend$/),
    );
  });

  it('gives up after the timeout with the holder, without running anything', async () => {
    const events: string[] = [];
    const runner = new FakeLockRunner([false]);
    const ds = fakeDataSource({ runner, migrations: [migration('A1700000000001')], events });

    const error = await runMigrationsWithLock(ds, { logger: silentLogger(), timeoutMs: 50 }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(MigrationLockTimeoutError);
    expect((error as MigrationLockTimeoutError).holder).toMatchObject({ pid: 4242, heldForSeconds: 12 });
    expect((error as Error).message).toContain('holderPid=4242');
    expect((error as Error).message).toContain('pg_terminate_backend');
    expect((error as Error).message).not.toContain('SELECT secret');
    expect(events).toEqual([]);
    expect(runner.calls).not.toContain('unlock');
    expect(runner.released).toBe(true);
    expect(shouldRetryDataSourceError(error)).toBe(true);
  });

  it('names the failed migration with secret-free diagnostics and still releases the lock', async () => {
    const logger = silentLogger();
    const runner = new FakeLockRunner([true]);
    const typeormLog: string[] = [];
    const ds = fakeDataSource({
      runner,
      typeormLog,
      migrations: [
        migration('CreateUsers1700000000001'),
        migration('AddUniqueEmail1700000000002', async () => {
          throw uniqueViolation();
        }),
        migration('Later1700000000003'),
      ],
      events: [],
    });

    const error = (await runMigrationsWithLock(ds, { logger }).catch((e: unknown) => e)) as MigrationRunError;

    expect(error).toBeInstanceOf(MigrationRunError);
    expect(error.diagnostics).toEqual({
      failedMigration: 'AddUniqueEmail1700000000002',
      pending: ['CreateUsers1700000000001', 'AddUniqueEmail1700000000002', 'Later1700000000003'],
      sqlState: '23505',
      table: 'users',
      column: null,
      constraint: 'uq_users_email',
      errorClass: 'Error',
      hint: expect.stringContaining('Deduplicate the data'),
      outcome: expect.stringContaining('rolled back'),
    });
    for (const text of [error.message, ...logger.error.mock.calls.flat()]) {
      expect(text).toContain('migration=AddUniqueEmail1700000000002');
      expect(text).not.toContain('person@example.com');
      expect(text).not.toContain('confession text');
      expect(text).not.toContain('duplicate key value');
    }
    // TypeORM's own raw failure line is suppressed; progress lines are kept.
    expect(typeormLog).toEqual(['Migration CreateUsers1700000000001 has been executed successfully.']);
    expect(runner.calls).toEqual(['lock:acquired', 'unlock', 'release']);
    expect(shouldRetryDataSourceError(error)).toBe(false);
  });
});

describe('migration failure diagnostics', () => {
  it.each([
    ['42P01', /sorts after the migration that creates the table/],
    ['42P07', /IF NOT EXISTS/],
    ['23505', /Deduplicate/],
    ['55P03', /lock/],
    ['57014', /statement_timeout/],
    ['XX000', /SQLSTATE XX000/],
  ])('hints for SQLSTATE %s', (code, pattern) => {
    expect(hintForSqlState(code)).toMatch(pattern);
  });

  it('describes the schema state for each transaction mode', () => {
    const base = { failedMigration: 'A1', pending: ['A1'] };
    expect(describeMigrationFailure(new Error('x'), { ...base, transaction: 'all' }).outcome).toMatch(/schema is unchanged/);
    expect(describeMigrationFailure(new Error('x'), { ...base, transaction: 'each' }).outcome).toMatch(/before the failed one were applied/);
    expect(describeMigrationFailure(new Error('x'), { ...base, transaction: 'none' }).outcome).toMatch(/partly applied/);
  });

  it('drops driver fields that are not plain identifiers', () => {
    const error = Object.assign(new Error('boom'), {
      code: 'not-a-sqlstate',
      table: "users'; DROP TABLE x; --",
      constraint: 'uq ok?',
    });
    const d = describeMigrationFailure(error, { failedMigration: null, pending: [], transaction: 'all' });
    expect(d).toMatchObject({ sqlState: null, table: null, constraint: null, failedMigration: null });
    expect(formatMigrationFailure(d)).toContain('migration=unknown sqlState=none');
  });
});

describe('migration lock key', () => {
  it('is shared with the Render prestart baseline step', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const prestart = require('../../../scripts/render-prestart.js');
    expect(prestart.MIGRATION_LOCK_KEY).toBe(MIGRATION_LOCK_KEY.toString());
    expect(Buffer.from(MIGRATION_LOCK_KEY.toString(16), 'hex').toString('ascii')).toBe('xconfess');
  });
});
