# Migration locking during parallel startup

In production every instance runs pending migrations on boot (`TYPEORM_MIGRATIONS_RUN=true`), and so does `npm run backend:migration:run`. TypeORM 0.3 takes no lock first. When several processes start together (a rolling deploy, autoscaling, a crash loop), each reads the `migrations` table, sees the same pending list and runs it:

- non-idempotent DDL (`CREATE TABLE`, `ADD COLUMN`) succeeds on one instance and crashes the boot of the others;
- idempotent migrations (`IF NOT EXISTS`) run, and are recorded, more than once;
- instances that start on an empty history also race to create the `migrations` table itself.

`src/database/migration-lock.postgres.spec.ts` reproduces this. Its control test boots three instances through TypeORM's own unlocked path, and two of them fail.

The Render prestart baseline step (`scripts/render-prestart.js`) had the same check-then-act race: two instances could both see an empty history and both insert the baseline rows.

## How runs are serialized

Every path that changes the migration history first takes a **PostgreSQL session-level advisory lock** on its own connection:

| Path | Code |
| --- | --- |
| App boot (`TYPEORM_MIGRATIONS_RUN`) | `TypeOrmModule.forRootAsync({ dataSourceFactory: createMigrationLockedDataSourceFactory() })` in `app.module.ts`. TypeORM's unlocked `migrationsRun` is switched off and the factory runs the migrations under the lock. |
| `npm run backend:migration:run` | `scripts/migration-run.ts`. The old TypeORM CLI command is still available as `migration:run:unlocked`. |
| Render prestart baseline | `baselineExistingSchema()` in `scripts/render-prestart.js` |

The lock key is `8674899827200717683` (the ASCII bytes of `xconfess`). It is shared by all three paths, and a unit test keeps the backend and script constants in sync.

Properties:

- **One runner at a time.** The pending list is read only after the lock is acquired. Instances that waited find nothing pending and continue booting.
- **No stale locks.** The lock belongs to the database session, so it is released when the holder's connection closes, including when the process crashes or is killed. There is no lock row to clean up.
- **Bounded waits.** Waiters poll with backoff and log `migration_lock_waiting waitedMs=… holderPid=… holderApp=…` every 15 s. After `MIGRATION_LOCK_TIMEOUT_MS` (default 10 minutes) they fail with `MigrationLockTimeoutError`, which names the holder backend. A lock timeout is retried by the app's normal database connection retry.
- **Advisory locks are per database.** Deploys that point at different databases do not block each other.

## When a migration fails

All runs use `transaction: 'all'`. If any migration in the batch fails, nothing from the batch is committed: the schema and the `migrations` table are exactly as they were. Every instance that tries again fails the same way, so the app does **not** retry a `MigrationRunError` (`toRetry` in `database.config.ts`). It fails fast with one diagnostic line instead:

```
migration_failed migration=AddMessageHistoryPaginationIndexes20260927000001 sqlState=42P01 errorClass=QueryFailedError pendingInRun=66 — rolled back: no migration from this run was applied or recorded; the schema is unchanged. Likely cause: a table it uses does not exist yet. Check that its class-name timestamp sorts after the migration that creates the table (TypeORM orders by the last 13 digits).
```

The line includes the failing migration, the SQLSTATE, the table, column and constraint names when the driver reports them, the number of migrations pending in the run, the state the schema was left in, and a hint keyed on the SQLSTATE (missing relation, duplicate object, unique/NOT NULL/FK/CHECK violation by existing rows, failed type conversion, lock or statement timeout, deadlock, missing privilege).

It never includes the driver's message or detail, the SQL, row values or connection details: those can quote data (`Key (email)=(…) already exists`). TypeORM's own `Migration "…" failed, error: <driver message>` log line, which TypeORM prints even with logging off, is suppressed during locked runs for the same reason.

### Operator checklist

1. Read the `migration_failed` line: the migration name and hint usually point at the fix.
2. Reproduce against a copy of the database with `npm run backend:migration:run`. The run is still locked, so it is safe while instances are up.
3. Fix the migration and deploy. Instances pick it up on their next boot.
4. If instances are stuck in `migration_lock_waiting`, the line names the holder's pid. Ending that backend (`SELECT pg_terminate_backend(<pid>)`) rolls back its migration transaction and releases the lock.

## Tests

- `src/database/migration-lock.spec.ts`: lock ordering, waiting and timeout, failure diagnostics and redaction, retry policy, and the shared key.
- `src/database/migration-lock.postgres.spec.ts` (reliability job, PostgreSQL), each scenario on its own disposable database:
  - the unlocked control race;
  - four instances booting together apply each migration exactly once, from one backend, with consistent schema and data;
  - a failing migration under concurrency: every instance fails with the same diagnostics, nothing is committed, the lock is released, and no row value is logged;
  - a crashed lock holder releases the lock and the waiter continues;
  - a lock timeout names the holder pid;
  - three concurrent Render prestart runs baseline the history exactly once.
