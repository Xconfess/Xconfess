import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { User } from '../../src/user/entities/user.entity';
import { CryptoUtil } from '../../src/common/crypto.util';

export const describePostgres =
  process.env.PG_INTEGRATION === 'true' ||
  (process.env.CI === 'true' && process.env.DB_HOST)
    ? describe
    : describe.skip;

/** Leftovers older than this are treated as orphans of an interrupted run. */
export const ORPHAN_MAX_AGE_MS = 60 * 60 * 1000;

const SCHEMA_PREFIX = 'reliability';
const ISOLATED_NAME = /^[a-z][a-z_]*_(\d{10})_[0-9a-f]{12,}$/;

/**
 * `<prefix>_<unix seconds>_<random hex>`: unique across parallel workers, and
 * the timestamp lets {@link sweepOrphans} tell an interrupted run's leftovers
 * from a live run's objects.
 */
export function isolatedName(prefix: string): string {
  const seconds = Math.floor(Date.now() / 1000);
  // 16 hex chars keeps names under Postgres' 63-byte identifier limit.
  return `${prefix}_${seconds}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function connectionOptions() {
  return {
    type: 'postgres' as const,
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    username: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  };
}

function isOrphan(name: string, prefix: string, maxAgeMs: number): boolean {
  const match = ISOLATED_NAME.exec(name);
  if (!match || !name.startsWith(`${prefix}_`)) return false;
  return Date.now() - Number(match[1]) * 1000 > maxAgeMs;
}

/**
 * Drops schemas (and, with `databasePrefix`, databases) left behind by runs
 * that were killed before their teardown ran. Only names produced by
 * {@link isolatedName} that are older than `maxAgeMs` are touched, so live
 * parallel runs and anything not created by these helpers are never dropped.
 */
export async function sweepOrphans(
  ds: DataSource,
  { maxAgeMs = ORPHAN_MAX_AGE_MS, databasePrefix = 'xconfess' } = {},
): Promise<{ schemas: string[]; databases: string[] }> {
  const schemas = (
    await ds.query(
      `SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE $1`,
      [`${SCHEMA_PREFIX}\\_%`],
    )
  )
    .map((r: { name: string }) => r.name)
    .filter((name: string) => isOrphan(name, SCHEMA_PREFIX, maxAgeMs));
  for (const name of schemas) {
    await ds.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
  }

  const databases = (
    await ds.query(
      `SELECT datname AS name FROM pg_database WHERE datname LIKE $1`,
      [`${databasePrefix}\\_%`],
    )
  )
    .map((r: { name: string }) => r.name)
    .filter((name: string) => isOrphan(name, databasePrefix, maxAgeMs));
  for (const name of databases) {
    await ds.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
  return { schemas, databases };
}

/**
 * Each suite owns a schema; never drops or truncates the caller's tables.
 * Tables come from the entity metadata (`synchronize`), as in CI; specs that
 * need migration behaviour run migrations explicitly against this schema.
 */
export async function createReliabilityDatabase(): Promise<DataSource> {
  const schema = isolatedName(SCHEMA_PREFIX);
  const ds = new DataSource({
    ...connectionOptions(),
    schema,
    entities: [__dirname + '/../../src/**/*.entity.ts'],
    extra: {
      max: 25,
      options: `-c search_path=${schema},public -c statement_timeout=10000`,
    },
  });
  await ds.initialize();
  try {
    // Best effort: a failed sweep must never fail the suite that triggered it.
    await sweepOrphans(ds).catch(() => undefined);
    await ds.query(`CREATE SCHEMA "${schema}"`);
    await ds.synchronize();
    return ds;
  } catch (error) {
    await destroyReliabilityDatabase(ds);
    throw error;
  }
}

export async function destroyReliabilityDatabase(
  ds?: DataSource,
): Promise<void> {
  if (!ds?.isInitialized) return;
  try {
    await ds.query(
      `DROP SCHEMA IF EXISTS "${(ds.options as { schema: string }).schema}" CASCADE`,
    );
  } finally {
    await ds.destroy();
  }
}

/** Runs `fn` against a fresh isolated schema and drops it even if `fn` throws. */
export async function withReliabilityDatabase<T>(
  fn: (ds: DataSource) => Promise<T>,
): Promise<T> {
  const ds = await createReliabilityDatabase();
  try {
    return await fn(ds);
  } finally {
    await destroyReliabilityDatabase(ds);
  }
}

export async function createTestUser(ds: DataSource): Promise<User> {
  const username = `test_${randomUUID()}`;
  const email = `${username}@example.invalid`;
  const encrypted = CryptoUtil.encrypt(email);
  return ds.getRepository(User).save({
    username,
    password: 'synthetic-test-hash',
    emailEncrypted: encrypted.encrypted,
    emailIv: encrypted.iv,
    emailTag: encrypted.tag,
    emailHash: CryptoUtil.hash(email),
  });
}
