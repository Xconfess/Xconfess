/**
 * Entity ↔ schema drift check (#2540).
 *
 *   npm run backend:schema:drift                 # compare an already-migrated database
 *   npm run backend:schema:drift -- --migrate    # apply pending migrations first
 *   npm run backend:schema:drift -- --json       # machine-readable result
 *   npm run backend:schema:drift -- --print-keys # blocking keys only, one per line
 *
 * Connects with the same settings as `migration:run` (data-source.ts). The
 * comparison only means something against a schema built by migrations
 * alone, so the check refuses to run while migrations are pending. CI runs
 * it on a fresh PostgreSQL right after `backend:migration:smoke`.
 *
 * Exits non-zero on drift not covered by src/database/schema-drift.exceptions.ts,
 * on stale or malformed exceptions, on pending migrations and on connection
 * errors. Output contains only table, column, index and type names.
 */
import dataSource from '../data-source';
import { inspectMigrationDrift } from '../src/database/migration-drift';
import {
  formatSchemaDriftReport,
  inspectSchemaDrift,
  validateSchemaDriftExceptions,
} from '../src/database/schema-drift';
import { SCHEMA_DRIFT_EXCEPTIONS } from '../src/database/schema-drift.exceptions';

function redact(message: string): string {
  let safe = message;
  for (const secret of [process.env.DB_PASSWORD, process.env.DB_USERNAME]) {
    if (secret) safe = safe.split(secret).join('[redacted]');
  }
  return safe;
}

async function main(): Promise<void> {
  const migrate = process.argv.includes('--migrate');
  const asJson = process.argv.includes('--json');
  const printKeys = process.argv.includes('--print-keys');

  const problems = validateSchemaDriftExceptions(SCHEMA_DRIFT_EXCEPTIONS);
  if (problems.length > 0) {
    console.error('Schema drift exceptions are invalid:');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }

  try {
    await dataSource.initialize();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`Schema drift check could not connect to the database: ${redact(message)}`);
    process.exitCode = 1;
    return;
  }

  try {
    if (migrate) {
      const applied = await dataSource.runMigrations({ transaction: 'all' });
      console.log(`Applied ${applied.length} pending migrations.`);
    }

    const migrations = await inspectMigrationDrift(dataSource);
    if (!migrations.ok) {
      console.error(
        `Schema drift check needs a fully migrated database (migration status: ${migrations.status}, pending: ${migrations.pending.length}). Run with --migrate or apply migrations first.`,
      );
      process.exitCode = 1;
      return;
    }

    const result = await inspectSchemaDrift(dataSource, SCHEMA_DRIFT_EXCEPTIONS);

    if (printKeys) {
      for (const item of result.blocking) console.log(item.key);
    } else if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatSchemaDriftReport(result));
    }

    if (!result.ok) {
      console.error('Schema drift check failed: the migrated schema does not match the entities.');
      process.exitCode = 1;
      return;
    }
    console.log('Schema drift check passed.');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`Schema drift check failed: ${redact(message)}`);
    process.exitCode = 1;
  } finally {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
}

void main();
