import { MigrationInterface, QueryRunner } from 'typeorm';

export class HashExportDownloadTokens20260723000002
  implements MigrationInterface
{
  name = 'HashExportDownloadTokens20260723000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const hasExportRequests = await queryRunner.hasTable('export_requests');

    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM pg_type t
          WHERE t.typname = 'audit_logs_action_enum'
        ) THEN
          ALTER TYPE "audit_logs_action_enum" ADD VALUE IF NOT EXISTS 'export_download_failed';
        END IF;
      END $$;
    `);

    if (!hasExportRequests) {
      return;
    }

    await queryRunner.query(`
      ALTER TABLE "export_requests"
        ADD COLUMN IF NOT EXISTS "downloadTokenHash" VARCHAR(64) NULL;
    `);

    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_name = 'export_requests'
            AND column_name = 'downloadToken'
        ) THEN
          UPDATE "export_requests"
          SET "downloadTokenHash" = NULL,
              "downloadToken" = NULL
          WHERE "downloadToken" IS NOT NULL;
        END IF;
      END $$;
    `);

    await queryRunner.query(`
      ALTER TABLE "export_requests"
        DROP COLUMN IF EXISTS "downloadToken";
    `);
  }

  /**
   * Forward-only for data (#2541): the plaintext tokens purged by `up` cannot
   * be reconstructed, so rolling back only restores the (empty, nullable)
   * legacy `downloadToken` column. Recovering the plaintext values requires
   * restoring a pre-migration backup — see
   * docs/transaction-and-migration-rollback.md#destructive-data-migrations.
   *
   * `downloadTokenHash` is deliberately kept: it is owned by
   * AddDownloadTokenToExportRequests20260422000000 (which runs earlier and
   * drops it in its own `down`), and it holds the hashes of every download
   * link issued since this migration. Dropping it here would invalidate all
   * outstanding export links with no way to recover them.
   */
  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await queryRunner.hasTable('export_requests'))) {
      return;
    }

    await queryRunner.query(`
      ALTER TABLE "export_requests"
        ADD COLUMN IF NOT EXISTS "downloadToken" VARCHAR(255) NULL;
    `);
  }
}
