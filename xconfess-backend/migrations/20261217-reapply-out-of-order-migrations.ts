import { MigrationInterface, QueryRunner } from 'typeorm';
import { AddMessageHistoryPaginationIndexes20260927000001 } from './20260927000001-add-message-history-pagination-indexes';
import { AddConfessionAnonymousUserIndex20260927000002 } from './20260927000002-add-confession-anonymous-user-index';
import { AddMessageIdempotencyKey20261022000001 } from './20261022000001-add-message-idempotency-key';
import { AddVersionToReports20260927000001 } from '../src/migrations/20260927000001-add-version-to-reports';

/**
 * Re-applies four migrations that run too early on an empty database (#2540).
 *
 * TypeORM orders migrations by the last 13 digits of the class name. These
 * four use 14-digit timestamps ("…0260927000001"), so on an empty database
 * they sort before the 8-digit-dated migrations that create their tables
 * ("…2025062700000") and fail with `relation does not exist`, which aborted
 * every clean `migration:run`.
 *
 * Their names are already recorded in deployed `migrations` tables, so they
 * cannot be renamed. Instead they now skip when their table is missing, and
 * this migration, ordered after all of them, runs them again. Each one is
 * idempotent (`IF NOT EXISTS`) and is only run when its table exists:
 *
 *  - Deployed databases: the originals already ran; this is a no-op.
 *  - Empty databases: the originals skipped; this creates the columns and
 *    indexes once the tables exist.
 *
 * No data is changed.
 */
export class ReapplyOutOfOrderMigrations2026121700000 implements MigrationInterface {
  name = 'ReapplyOutOfOrderMigrations2026121700000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const steps: Array<[string, MigrationInterface]> = [
      ['messages', new AddMessageHistoryPaginationIndexes20260927000001()],
      ['reports', new AddVersionToReports20260927000001()],
      ['anonymous_confessions', new AddConfessionAnonymousUserIndex20260927000002()],
      ['messages', new AddMessageIdempotencyKey20261022000001()],
    ];
    for (const [table, migration] of steps) {
      if (await queryRunner.hasTable(table)) await migration.up(queryRunner);
    }
  }

  public async down(): Promise<void> {
    // Intentionally empty: the columns and indexes belong to the original
    // migrations, whose own down() methods remove them.
  }
}
