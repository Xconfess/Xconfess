# Entity ↔ schema drift check

`npm run backend:schema:drift` compares the TypeORM entity metadata with a PostgreSQL schema built **only by migrations**. It catches an entity change that shipped without a migration, or a migration that builds something other than what the entity declares. Before this check, those problems only surfaced as SQL errors at runtime, on a database that happened to be built differently.

It complements the other database checks:

| Check | Question it answers |
| --- | --- |
| `backend:migration:smoke` | Do all migrations apply to an empty database? |
| `backend:migration:drift` | Has this database run every migration this build ships? |
| `backend:schema:drift` | Do the migrations build the schema the entities expect? |

## In CI

The `Database / migration smoke (PostgreSQL 16)` job applies every migration to an empty PostgreSQL 16 database, then runs `backend:schema:drift` on the result. The job fails when:

- a finding is not covered by an exception;
- an exception no longer matches anything (it is *stale*: the drift was fixed, so delete the entry so the drift cannot come back unnoticed);
- the exceptions file has duplicate or malformed keys, or an entry without a reason;
- migrations are still pending, because then the comparison would be meaningless.

`src/database/schema-drift.postgres.spec.ts` runs the same comparison in the reliability test job and also checks every finding type against fixture entities.

## What is compared

| Finding | Meaning |
| --- | --- |
| `missing_table` | Entity table not in the schema |
| `missing_column` | Entity column not in its table |
| `type_mismatch` | Base type, array-ness, `varchar` length or `numeric` precision/scale differ |
| `nullability_mismatch` | `NULL` / `NOT NULL` differs |
| `enum_values_missing` | Entity enum values the database enum type lacks |
| `primary_key_mismatch` | Primary key columns differ |
| `missing_unique` | No unique index on exactly the declared columns (and predicate) |
| `missing_index` | No index starting with the declared columns in order (and with the same predicate, for partial indexes) |
| `unmapped_required_column` | A `NOT NULL` column without a default that the entity does not map, so every insert through TypeORM fails |

Relation join columns (`@ManyToOne` + `@JoinColumn` with no `@Column`) are compared like any other column. Their expected type is the type of the key they reference.

**Not compared:** column defaults, index names and sort direction, foreign keys (`MigrationVerificationService.checkForeignKeyIntegrity` covers those at startup), views, and tables, columns or indexes the entities do not declare. Migrations add many performance indexes on purpose.

The report lists, for each finding, the table and column, the entity value and the database value, plus a fix hint. It contains only schema names, never row data or connection details.

## Exceptions

`xconfess-backend/src/database/schema-drift.exceptions.ts` lists the documented exceptions. Each entry has the finding's exact key (`kind:target`, as printed by the report or by `npm run backend:schema:drift -- --print-keys`), a category and a reason.

- **`intentional`**: the schema differs from the entity on purpose. Today these are three `analytics_events` indexes that the migration builds as partial indexes (`WHERE … IS NOT NULL`), which `@Index` cannot express. They behave the same for every query the code runs.
- **`known-drift`**: drift that was already there when the check was added. It is real, and each entry's reason names the cause and the fix. The list may only shrink. **Do not add `known-drift` entries for new changes: write the migration.**

## Drift found when the check was added

On an empty database, migrations alone build a schema that differs a lot from the entities. 81 findings were recorded as `known-drift`, alongside the 3 intentional ones:

- **21 tables are never created by any migration**, including `user`, `anonymous_confessions`, `comments` and `notifications`. Deployed databases got them from `TYPEORM_SYNCHRONIZE` before migrations existed and were then baselined by `scripts/render-prestart.js`.
- **Migration ordering.** TypeORM orders migrations by the last 13 digits of the class name. Classes with 14-digit timestamps (`…20260427000001` → `0260427000001`) therefore sort *before* the 8-digit-dated migrations that create their tables (`…2026012600000`). Guarded ones skip silently on an empty database.
- **Migrations in `src/database/migrations/` never run**: neither `data-source.ts` nor `src/config/database.config.ts` loads that directory.
- **`reports`**: `CreateReportsTable1780000000000` sorts first and creates a legacy table (integer ids, old enum values), so the entity-shaped migration finds the table and does nothing.
- **`messages`** has integer `senderId` / `confessionId` while the referenced keys are `uuid`.

### Migration fix included with the check

Four ordering-affected migrations were not guarded. They crashed with `relation … does not exist` and aborted every clean `migration:run`, so before this change no clean migrated schema could be built at all:

- `AddMessageHistoryPaginationIndexes20260927000001`
- `AddVersionToReports20260927000001`
- `AddConfessionAnonymousUserIndex20260927000002`
- `AddMessageIdempotencyKey20261022000001`

Their names are recorded in deployed `migrations` tables, so they keep their names. Each now skips when its table is missing. The new migration `ReapplyOutOfOrderMigrations2026121700000` sorts after all of them and runs them again when the tables exist. All four are idempotent (`IF NOT EXISTS`), so on deployed databases this is a no-op, and on empty databases it creates the columns and indexes. No data is changed.

## Fixing a finding

1. Write a migration under `xconfess-backend/src/migrations/` (or change the entity, if the database is right).
2. Run the check against an empty database. The README's *Migration smoke* section shows the commands.
3. If the finding was listed as `known-drift`, the check now reports that entry as stale. Delete it.
