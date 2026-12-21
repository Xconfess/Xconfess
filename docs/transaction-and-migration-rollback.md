# Transaction and Migration Rollback Guarantees

This page covers two questions: what is guaranteed to roll back when a
multi-step database operation fails, and which schema migrations can be
reverted safely. The tests named here are the executable form of these claims.

## Transactions

A failed step must leave no earlier write behind. Every multi-step write runs in
one `DataSource.transaction` (or `manager.transaction`), and any thrown error
rolls back the whole callback. Side effects that leave the database (events,
cache eviction, notifications) run only after commit.

| Operation                         | Steps inside the transaction                                   | Covered by                                                                 |
| --------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Confession creation               | Anonymous user, confession, tags, moderation log                | `confession-side-effects.postgres.spec.ts` (PostgreSQL, CI only). It simulates these tables and does not call `ConfessionService.create`, so the service itself has no rollback test yet. |
| Reaction creation                 | Duplicate check, reaction insert, outbox event                  | `reaction.service.spec.ts` ("rolls back the reaction ... outbox write fails") |
| Moderation state transition       | Locked read, state change, audit entry                          | `transaction-rollback.spec.ts` ("restores the previous status ...")          |
| Moderation webhook result         | Moderation log sync, confession update                          | `transaction-rollback.spec.ts`, `moderation-webhook.controller.spec.ts`      |

### Behaviour that differs from a plain rollback

- **Reaction unique race.** A concurrent duplicate reaction violates
  `uq_reaction_confession_user`. The insert runs under a savepoint so only that
  statement is undone, and the winning row is returned. Other errors still roll
  back the whole transaction.
- **Audit writes.** `AuditLogService.log()` catches and logs its own write
  errors so that an audit outage does not block moderation. A failed audit write
  therefore does not roll back the state change. Only an error that escapes the
  audit call rolls it back.
- **Redelivered webhooks.** A webhook whose transaction rolled back is not
  recorded as delivered. The next delivery with the same hash is applied, not
  treated as a duplicate.

### Running the PostgreSQL-backed checks

Specs named `*.postgres.spec.ts` run only when `CI=true` and `DB_HOST` is set.
Local runs skip them. They use temporary tables, so they can run against a
shared development database.

## Migrations

Migrations are grouped by what `down` can restore.

- **Reversible, no data loss.** `down` restores the previous schema and no rows
  are removed.
- **Reversible, data loss.** `down` restores the schema, but the rows the
  migration created are removed.
- **Not reversible.** `down` is a no-op because the previous values cannot be
  reconstructed.

| Migration                                         | Class                | What `down` does                                  | Data-loss caveat and recovery                                                                                 |
| ------------------------------------------------- | -------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `20260721000001-create-confession-idempotency-records` | Reversible, data loss | Drops the FK, indexes, then the table             | All idempotency records are deleted. Retries of recent keys stop being deduplicated until the table is recreated and traffic refills it. Recovery: re-run `up`. |
| `20260723000001-add-audit-report-composite-indexes` | Reversible           | Drops the five composite indexes                  | No data loss. Admin audit and report filters become slower until `up` is re-run.                              |
| `20260725000001-backfill-default-key-version`     | Not reversible       | No-op                                             | Rows that had `key_version = NULL` keep `'v1'` after rollback. `'v1'` is a valid value, so this is intended. Recovery: none needed; restore from backup only if NULLs must return. |
| `20260725000002-add-unique-idempotency-key-to-tips` | Reversible           | Replaces the partial unique index with a plain index | No data loss. **Rolling back removes the double-credit guard**, so do not roll back while tip verification is live. |
| `20260725000003-add-unique-reaction-constraint`   | Reversible           | Drops the unique index                             | No data loss. `up` fails if duplicate `(confession_id, anonymous_user_id)` rows exist. Find them with the query below, delete the extras, then re-run `up`. |

Duplicate reactions that block `20260725000003`:

```sql
SELECT confession_id, anonymous_user_id, COUNT(*)
FROM reaction
GROUP BY confession_id, anonymous_user_id
HAVING COUNT(*) > 1;
```

### Tests

`src/database/recent-migration-rollback.spec.ts` runs `up` and `down` for each
migration above against a recording query runner. It checks:

- the exact DDL issued, and that `down` drops dependents before their parents;
- that guarded migrations do nothing when their table is absent;
- that the backfill's `down` issues no SQL.

These tests check the generated SQL. They do not prove the database accepts it.
The PostgreSQL migration checks (`migration-verification.postgres.spec.ts`) cover
that.

### Before shipping a schema change

1. Classify it using the table above, and add it to the table in the same PR.
2. Add a row to the rollback spec for each new migration.
3. If the `down` is a no-op or drops rows, say so in the PR body with the
   recovery steps.
4. Confirm `npm run backend:migration:show` lists the migration with no
   class-name errors (see the [Contributor Guide](CONTRIBUTOR_GUIDE.md#database-migrations)).

## Destructive data migrations

These migrations rewrite, encrypt or purge existing user data, so `down`
cannot always put the previous values back. Each one either has an explicit
safeguard or is documented as forward-only for its data (#2541).

| Migration | What `up` does to user data | Rollback (`down`) | Strategy |
| --- | --- | --- | --- |
| `migrations/20260723000001-hash-export-download-tokens.ts` (`HashExportDownloadTokens20260723000002`) | Nulls every plaintext export download token, then drops the `downloadToken` column. `downloadTokenHash` is kept. | Re-adds an empty, nullable `downloadToken` column. **Keeps `downloadTokenHash`**, which belongs to `20260422000000-add-download-token-to-export-requests` and holds every link issued since the migration. | **Forward-only for data.** Purged plaintext tokens cannot be rebuilt. Users request a new export link; restore a backup only if the old links must work again. |
| `migrations/1774880000000-AddDataProcessingConsentToPrivacySettings.ts` | Sets `privacy_settings.dataProcessingConsent = true` on rows that have no value. Explicit values are left alone. | Removes the key **only where it is `true`**, the only value `up` writes. An explicit opt-out (`false`) survives rollback. | **Safeguarded.** `up → down → up` leaves every row as the first `up` did. Before #2541, `down` dropped the key everywhere, so a later `up` turned opt-outs back into consent. |
| `migrations/20250122-add-role-to-user.ts` (`AddRoleToUser2025012200000`) | Copies `isAdmin = true` into `role = 'admin'`, then drops `isAdmin`. | Copies `role = 'admin'` back into `isAdmin`, then drops `role`. | **Reversible for admin flags.** Values added to the role enum later (for example `moderator`) cannot be stored in `isAdmin`. Rolling back past `20260628000002-add-moderator-user-role` turns moderators into plain users, so restore a backup instead. |
| `src/migrations/20260725000001-backfill-default-key-version.ts` | Sets `key_version = 'v1'` where it is `NULL`. | No-op. | **Forward-only** (see the migrations table above). |

Plaintext emails were moved to encrypted and hashed columns before migrations
were tracked here (`migrations/email-migration.spec.ts` is a historical
sketch). No migration in either migrations directory decrypts or
re-encrypts data. A future one must be added to this table.

### Backup and restore for destructive migrations

1. **Before deploy**, take a PostgreSQL snapshot or `pg_dump` of the target
   database and record its identifier in the release notes.
2. **Prove it restores.** Run
   `npm run database:restore:verify -- --backup=/absolute/path/to/backup.sql`
   ([Database Backup Restore Verification](database-backup-restore-verification.md),
   [PostgreSQL Restore Drill](postgres-restore-drill.md)).
3. **Run the migration in staging first.** Compare the row counts of the
   tables it touches before and after.
4. **To roll back data that `down` cannot restore**, don't use
   `migration:revert`. Restore the verified snapshot into a disposable
   database, copy back only the affected columns, and follow the
   [Incident Rollback Runbook](incident-rollback-runbook.md) for ownership and
   evidence. Any rows changed after the deploy must be reconciled by hand.
5. Schema-only rollback through `migration:revert` is safe for the migrations
   above. Their `down` methods never delete rows or drop columns that still
   hold live data.

### Tests

- `src/database/destructive-migration-rollback.spec.ts` runs on every CI run
  (recording query runner). It pins the safeguards: the purge happens before
  the column drop, `down` never drops `downloadTokenHash`, and the consent
  rollback only targets `true`.
- `src/database/destructive-migration-rollback.postgres.spec.ts` runs each
  migration `up` / `down` / `up` against fixture rows in a throwaway
  PostgreSQL schema. It runs with `PG_INTEGRATION=true` (or `CI=true` and
  `DB_HOST` set), for example against a disposable container:

  ```bash
  docker run -d --rm --name xconfess-mig-pg -e POSTGRES_PASSWORD=pg -e POSTGRES_USER=pg \
    -e POSTGRES_DB=xconfess_test -p 127.0.0.1:55432:5432 postgres:16-alpine
  PG_INTEGRATION=true DB_HOST=127.0.0.1 DB_PORT=55432 DB_USERNAME=pg DB_PASSWORD=pg \
    DB_NAME=xconfess_test npx jest src/database/destructive-migration-rollback
  docker stop xconfess-mig-pg
  ```
