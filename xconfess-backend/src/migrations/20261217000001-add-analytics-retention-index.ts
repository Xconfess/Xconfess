import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAnalyticsRetentionIndex20261217000001
  implements MigrationInterface
{
  name = 'AddAnalyticsRetentionIndex20261217000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_analytics_events_occurred_at"
      ON "analytics_events" ("occurred_at");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'DROP INDEX IF EXISTS "idx_analytics_events_occurred_at";',
    );
  }
}
