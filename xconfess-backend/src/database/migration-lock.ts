import { Logger } from '@nestjs/common';
import { DataSource, DataSourceOptions, MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Serialized migration runs for parallel application startup (#2539).
 *
 * TypeORM (0.3.x) takes no lock before running migrations. When several
 * instances boot together with TYPEORM_MIGRATIONS_RUN=true (a rolling deploy,
 * autoscaling, a crash loop), each reads the `migrations` table, sees the
 * same pending list and runs it. Non-idempotent DDL then fails on every
 * instance but one, and idempotent migrations get applied and recorded twice.
 *
 * Every runner here first takes a PostgreSQL session-level advisory lock on
 * a dedicated connection:
 *
 *  - only one process at a time runs migrations; the others wait, then find
 *    nothing pending and continue booting;
 *  - the lock belongs to the session, so it is released even if the holder
 *    crashes or its connection is cut; there is no stale lock row to clear;
 *  - waiting is bounded (MIGRATION_LOCK_TIMEOUT_MS) and reports which
 *    backend holds the lock, never its query text;
 *  - a failed migration throws MigrationRunError, naming the migration, the
 *    SQLSTATE, the schema object involved and a fix hint. With the default
 *    `transaction: 'all'` nothing from the batch is committed, so the schema
 *    and the migrations table stay as they were before the run.
 *
 * Diagnostics never include driver messages or details: those can quote row
 * values (e.g. `Key (email)=(...) already exists`).
 */

/** Advisory lock key: the ASCII bytes of "xconfess" as a signed 64-bit integer. */
export const MIGRATION_LOCK_KEY = BigInt('0x78636f6e66657373');

export const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const POLL_INITIAL_MS = 100;
const POLL_MAX_MS = 2_000;
const WAIT_LOG_EVERY_MS = 15_000;

export interface MigrationLockLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface MigrationLockOptions {
  /** Give up waiting for the lock after this long. */
  timeoutMs?: number;
  /** TypeORM transaction mode; `all` keeps a failed batch fully rolled back. */
  transaction?: 'all' | 'each' | 'none';
  lockKey?: bigint;
  logger?: MigrationLockLogger;
}

export interface MigrationLockHolder {
  pid: number;
  applicationName: string | null;
  state: string | null;
  heldForSeconds: number | null;
}

export interface MigrationRunSummary {
  applied: string[];
  waitedMs: number;
}

/** Thrown when the lock is not acquired in time. Retrying later is safe. */
export class MigrationLockTimeoutError extends Error {
  readonly code = 'MIGRATION_LOCK_TIMEOUT';
  constructor(
    readonly waitedMs: number,
    readonly holder: MigrationLockHolder | null,
  ) {
    super(
      `migration_lock_timeout waitedMs=${waitedMs} ` +
        (holder
          ? `holderPid=${holder.pid} holderApp=${holder.applicationName ?? 'unknown'} holderState=${holder.state ?? 'unknown'} heldForSeconds=${holder.heldForSeconds ?? 'unknown'}`
          : 'holder=unknown') +
        ' — another process is still running migrations. If it is stuck, end that backend with pg_terminate_backend(holderPid); its migration transaction rolls back and the lock is released.',
    );
    this.name = 'MigrationLockTimeoutError';
  }
}

/** Secret-free description of a failed migration. */
export interface MigrationFailureDiagnostics {
  failedMigration: string | null;
  /** Migrations that were pending when this run started, in order. */
  pending: string[];
  sqlState: string | null;
  /** Schema object names from the driver error (no values). */
  table: string | null;
  column: string | null;
  constraint: string | null;
  errorClass: string;
  hint: string;
  /** What state the schema is in after the failure. */
  outcome: string;
}

/**
 * Thrown when a migration fails. Deterministic: restarting will fail the same
 * way, so the app does not retry it.
 */
export class MigrationRunError extends Error {
  readonly code = 'MIGRATION_FAILED';
  constructor(readonly diagnostics: MigrationFailureDiagnostics) {
    super(formatMigrationFailure(diagnostics));
    this.name = 'MigrationRunError';
  }
}

const SQLSTATE_HINTS: Array<[RegExp, string]> = [
  [/^42P01$/, 'a table it uses does not exist yet. Check that its class-name timestamp sorts after the migration that creates the table (TypeORM orders by the last 13 digits).'],
  [/^42703$/, 'a column it uses does not exist. Check migration order, or whether an earlier migration renamed or dropped it.'],
  [/^42P07$|^42701$|^42710$/, 'an object it creates already exists. Make it idempotent (IF NOT EXISTS) or confirm the database was baselined correctly.'],
  [/^23505$/, 'existing rows violate a new unique constraint/index. Deduplicate the data first (in a migration before this one).'],
  [/^23502$/, 'existing rows have NULLs in a column made NOT NULL. Backfill first or add a default.'],
  [/^23503$/, 'existing rows violate a new foreign key. Remove or fix orphaned rows first.'],
  [/^23514$/, 'existing rows violate a new CHECK constraint. Fix the data first.'],
  [/^22P02$|^42804$/, 'a type conversion failed. Add an explicit USING clause or clean up values that do not convert.'],
  [/^55P03$/, 'it timed out waiting for a table lock held by live traffic. Run it when the table is quiet, or raise lock_timeout for the migration.'],
  [/^57014$/, 'it ran longer than statement_timeout. Split the migration, or raise the timeout for the run.'],
  [/^40P01$/, 'it deadlocked with live traffic. Restarting usually succeeds; consider taking table locks in a fixed order.'],
  [/^42501$/, 'the database role lacks a privilege it needs. Grant it, or run migrations with the owner role.'],
];

export function hintForSqlState(sqlState: string | null): string {
  if (!sqlState) return 'the error has no SQLSTATE. Run the migration by hand against a copy of the database to see the full error.';
  return (
    SQLSTATE_HINTS.find(([pattern]) => pattern.test(sqlState))?.[1] ??
    `SQLSTATE ${sqlState}. See https://www.postgresql.org/docs/current/errcodes-appendix.html.`
  );
}

interface DriverErrorShape {
  code?: unknown;
  table?: unknown;
  column?: unknown;
  constraint?: unknown;
  driverError?: DriverErrorShape;
  name?: unknown;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$.]{0,127}$/;

function identifier(value: unknown): string | null {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : null;
}

/** Build diagnostics from a thrown error, keeping only safe fields. */
export function describeMigrationFailure(
  error: unknown,
  context: {
    failedMigration: string | null;
    pending: string[];
    transaction: 'all' | 'each' | 'none';
  },
): MigrationFailureDiagnostics {
  const shape = (error ?? {}) as DriverErrorShape;
  const driver = (shape.driverError ?? shape) as DriverErrorShape;
  const rawCode = driver.code ?? shape.code;
  const sqlState = typeof rawCode === 'string' && /^[0-9A-Z]{5}$/.test(rawCode) ? rawCode : null;
  const errorClass =
    error instanceof Error && IDENTIFIER.test(error.constructor.name)
      ? error.constructor.name
      : 'UnknownError';
  const outcome =
    context.transaction === 'all'
      ? 'rolled back: no migration from this run was applied or recorded; the schema is unchanged'
      : context.transaction === 'each'
        ? 'migrations before the failed one were applied and recorded; the failed one was rolled back'
        : 'no transaction: the failed migration may be partly applied; inspect the schema before retrying';
  return {
    failedMigration: context.failedMigration,
    pending: context.pending,
    sqlState,
    table: identifier(driver.table),
    column: identifier(driver.column),
    constraint: identifier(driver.constraint),
    errorClass,
    hint: hintForSqlState(sqlState),
    outcome,
  };
}

export function formatMigrationFailure(d: MigrationFailureDiagnostics): string {
  const objects = [
    d.table && `table=${d.table}`,
    d.column && `column=${d.column}`,
    d.constraint && `constraint=${d.constraint}`,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    `migration_failed migration=${d.failedMigration ?? 'unknown'} sqlState=${d.sqlState ?? 'none'} ` +
    `errorClass=${d.errorClass}${objects ? ` ${objects}` : ''} pendingInRun=${d.pending.length} — ` +
    `${d.outcome}. Likely cause: ${d.hint}`
  );
}

function migrationName(migration: MigrationInterface): string {
  return migration.name || migration.constructor.name;
}

function lockKeyParts(key: bigint): { classid: number; objid: number } {
  const unsigned = BigInt.asUintN(64, key);
  return {
    classid: Number(unsigned >> BigInt(32)),
    objid: Number(unsigned & BigInt(0xffffffff)),
  };
}

async function findLockHolder(
  runner: QueryRunner,
  key: bigint,
): Promise<MigrationLockHolder | null> {
  const { classid, objid } = lockKeyParts(key);
  try {
    const rows: Array<{
      pid: number;
      application_name: string | null;
      state: string | null;
      held_for_seconds: number | null;
    }> = await runner.query(
      `
        SELECT activity.pid,
               NULLIF(activity.application_name, '') AS application_name,
               activity.state,
               EXTRACT(EPOCH FROM now() - activity.state_change)::int AS held_for_seconds
        FROM pg_locks lock_row
        JOIN pg_stat_activity activity ON activity.pid = lock_row.pid
        WHERE lock_row.locktype = 'advisory'
          AND lock_row.granted
          AND lock_row.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND lock_row.classid = $1::int8::oid
          AND lock_row.objid = $2::int8::oid
          AND lock_row.objsubid = 1
        LIMIT 1
      `,
      [classid, objid],
    );
    const row = rows[0];
    return row
      ? {
          pid: Number(row.pid),
          applicationName: row.application_name,
          state: row.state,
          heldForSeconds: row.held_for_seconds === null ? null : Number(row.held_for_seconds),
        }
      : null;
  } catch {
    return null; // diagnostics only; pg_stat_activity may be restricted
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Acquire the migration lock on `runner`, polling with backoff. Throws
 * MigrationLockTimeoutError after `timeoutMs`.
 */
export async function acquireMigrationLock(
  runner: QueryRunner,
  options: { timeoutMs: number; lockKey: bigint; logger: MigrationLockLogger },
): Promise<number> {
  const started = Date.now();
  let delay = POLL_INITIAL_MS;
  let lastLog = -Infinity;
  for (;;) {
    const [{ locked }] = await runner.query(
      'SELECT pg_try_advisory_lock($1::bigint) AS locked',
      [options.lockKey.toString()],
    );
    const waited = Date.now() - started;
    if (locked) return waited;

    if (waited >= options.timeoutMs) {
      throw new MigrationLockTimeoutError(waited, await findLockHolder(runner, options.lockKey));
    }
    if (waited - lastLog >= WAIT_LOG_EVERY_MS || lastLog === -Infinity) {
      const holder = await findLockHolder(runner, options.lockKey);
      options.logger.log(
        `migration_lock_waiting waitedMs=${waited} holderPid=${holder?.pid ?? 'unknown'} holderApp=${holder?.applicationName ?? 'unknown'}`,
      );
      lastLog = waited;
    }
    await sleep(Math.min(delay, Math.max(0, options.timeoutMs - waited)));
    delay = Math.min(delay * 2, POLL_MAX_MS);
  }
}

/**
 * Run pending migrations while holding the migration lock. Safe to call from
 * any number of processes at once: exactly one applies the migrations; the
 * rest wait and then find nothing pending.
 */
export async function runMigrationsWithLock(
  dataSource: DataSource,
  options: MigrationLockOptions = {},
): Promise<MigrationRunSummary> {
  const logger = options.logger ?? new Logger('MigrationLock');
  const lockKey = options.lockKey ?? MIGRATION_LOCK_KEY;
  const transaction = options.transaction ?? 'all';
  const timeoutMs = options.timeoutMs ?? DEFAULT_MIGRATION_LOCK_TIMEOUT_MS;

  // A dedicated connection (on the primary) holds the session lock for the
  // whole run; TypeORM runs the migrations on its own connection.
  const lockRunner = dataSource.createQueryRunner('master');
  await lockRunner.connect();
  let locked = false;
  try {
    const waitedMs = await acquireMigrationLock(lockRunner, { timeoutMs, lockKey, logger });
    locked = true;

    // Read the pending list only after the lock is held: whatever another
    // process applied while we waited is no longer pending.
    let current: string | null = null;
    const pending: string[] = [];
    const executed = new Set(
      (await readExecutedMigrationNames(dataSource)) ?? [],
    );
    const restore: Array<() => void> = [];
    for (const migration of dataSource.migrations) {
      const name = migrationName(migration);
      if (!executed.has(name)) pending.push(name);
      const originalUp = migration.up;
      migration.up = async function (this: MigrationInterface, queryRunner: QueryRunner) {
        current = name;
        return originalUp.call(this, queryRunner);
      };
      restore.push(() => {
        migration.up = originalUp;
      });
    }

    // TypeORM always logs `Migration "X" failed, error: <driver message>`,
    // whatever `logging` says, and driver messages can quote row values.
    // MigrationRunError reports the failure safely instead.
    const typeormLogger = dataSource.logger;
    const originalLogMigration = typeormLogger?.logMigration;
    if (typeormLogger && originalLogMigration) {
      typeormLogger.logMigration = (message: string, queryRunner?: QueryRunner) =>
        / failed, error: /.test(message)
          ? undefined
          : originalLogMigration.call(typeormLogger, message, queryRunner);
      restore.push(() => {
        typeormLogger.logMigration = originalLogMigration;
      });
    }

    logger.log(
      `migration_lock_acquired waitedMs=${waitedMs} pending=${pending.length}`,
    );
    try {
      const applied = await dataSource.runMigrations({ transaction });
      const names = applied.map((migration) => migration.name);
      logger.log(
        `migration_run_complete applied=${names.length}${names.length ? ` migrations=${names.join(',')}` : ''}`,
      );
      return { applied: names, waitedMs };
    } catch (error) {
      const diagnostics = describeMigrationFailure(error, {
        failedMigration: current,
        pending,
        transaction,
      });
      const failure = new MigrationRunError(diagnostics);
      logger.error(failure.message);
      throw failure;
    } finally {
      restore.forEach((undo) => undo());
    }
  } finally {
    if (locked) {
      await lockRunner
        .query('SELECT pg_advisory_unlock($1::bigint)', [lockKey.toString()])
        .catch(() => undefined); // released with the session anyway
    }
    await lockRunner.release();
  }
}

async function readExecutedMigrationNames(dataSource: DataSource): Promise<string[] | null> {
  const table =
    (dataSource.options as { migrationsTableName?: string }).migrationsTableName ?? 'migrations';
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(table)) return null;
  const [{ exists }] = await dataSource.query<{ exists: boolean }[]>(
    'SELECT to_regclass($1::text) IS NOT NULL AS "exists"',
    [table],
  );
  if (!exists) return [];
  const rows = await dataSource.query<{ name: string }[]>(`SELECT "name" FROM "${table}"`);
  return rows.map((row) => row.name);
}

/**
 * `dataSourceFactory` for TypeOrmModule: initializes the DataSource with
 * TypeORM's own unlocked `migrationsRun` turned off, then runs migrations
 * under the lock when the options asked for them.
 */
export function createMigrationLockedDataSourceFactory(
  options: Omit<MigrationLockOptions, 'transaction'> = {},
) {
  return async (dataSourceOptions?: DataSourceOptions): Promise<DataSource> => {
    if (!dataSourceOptions) throw new Error('TypeORM options are required');
    const runMigrations = Boolean(dataSourceOptions.migrationsRun);
    const transaction =
      (dataSourceOptions as { migrationsTransactionMode?: 'all' | 'each' | 'none' })
        .migrationsTransactionMode ?? 'all';
    const dataSource = new DataSource({ ...dataSourceOptions, migrationsRun: false });
    await dataSource.initialize();
    if (!runMigrations) return dataSource;
    try {
      await runMigrationsWithLock(dataSource, { ...options, transaction });
      return dataSource;
    } catch (error) {
      await dataSource.destroy().catch(() => undefined);
      throw error;
    }
  };
}

/** For TypeOrmModule `toRetry`: a failed migration is not retried. */
export function shouldRetryDataSourceError(error: unknown): boolean {
  return !(error instanceof MigrationRunError);
}
