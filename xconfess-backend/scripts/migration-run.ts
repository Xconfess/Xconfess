/**
 * Apply pending migrations under the same advisory lock the application
 * takes on boot (#2539), so a manual run and instances booting at the same
 * time never apply the same migration twice.
 *
 *   npm run backend:migration:run
 *
 * Exits non-zero on failure. Output names the failed migration, the SQLSTATE
 * and the schema object involved, never driver messages, row values or
 * connection details.
 */
import dataSource from '../data-source';
import {
  MigrationLockTimeoutError,
  MigrationRunError,
  runMigrationsWithLock,
} from '../src/database/migration-lock';

function redact(message: string): string {
  let safe = message;
  for (const secret of [process.env.DB_PASSWORD, process.env.DB_USERNAME]) {
    if (secret) safe = safe.split(secret).join('[redacted]');
  }
  return safe;
}

const logger = {
  log: (message: string) => console.log(message),
  warn: (message: string) => console.warn(message),
  // runMigrationsWithLock logs the failure; main() prints it once.
  error: () => undefined,
};

async function main(): Promise<void> {
  try {
    await dataSource.initialize();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`Migration run could not connect to the database: ${redact(message)}`);
    process.exitCode = 1;
    return;
  }

  try {
    const { applied } = await runMigrationsWithLock(dataSource, {
      logger,
      timeoutMs: process.env.MIGRATION_LOCK_TIMEOUT_MS
        ? Number(process.env.MIGRATION_LOCK_TIMEOUT_MS)
        : undefined,
    });
    console.log(
      applied.length === 0
        ? 'No migrations are pending.'
        : `Applied ${applied.length} migration(s): ${applied.join(', ')}`,
    );
  } catch (error) {
    if (error instanceof MigrationRunError || error instanceof MigrationLockTimeoutError) {
      console.error(error.message);
    } else {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error(`Migration run failed: ${redact(message)}`);
    }
    process.exitCode = 1;
  } finally {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
}

void main();
