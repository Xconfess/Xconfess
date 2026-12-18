import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddDataProcessingConsentToPrivacySettings1774880000000
  implements MigrationInterface
{
  name = 'AddDataProcessingConsentToPrivacySettings1774880000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasPrivacySettingsColumn(queryRunner))) {
      return;
    }

    // Add dataProcessingConsent: true to all existing privacy_settings JSONB objects
    // where the key is missing.
    await queryRunner.query(`
      UPDATE "user" 
      SET "privacy_settings" = "privacy_settings" || '{"dataProcessingConsent": true}'::jsonb 
      WHERE "privacy_settings"->'dataProcessingConsent' IS NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasPrivacySettingsColumn(queryRunner))) {
      return;
    }

    // Safeguard (#2541): only strip the value `up` could have written
    // (`true`). An explicit opt-out (`false`) recorded by a user after this
    // migration ran is user data and must survive a rollback; stripping it
    // would let a later re-run of `up` silently flip it back to `true`.
    // up -> down -> up therefore leaves every row exactly as the first up did.
    await queryRunner.query(`
      UPDATE "user"
      SET "privacy_settings" = "privacy_settings" - 'dataProcessingConsent'
      WHERE "privacy_settings"->'dataProcessingConsent' = 'true'::jsonb
    `);
  }

  private async hasPrivacySettingsColumn(
    queryRunner: QueryRunner,
  ): Promise<boolean> {
    const result = await queryRunner.query(`
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'user'
        AND column_name = 'privacy_settings'
      LIMIT 1
    `);

    return result.length > 0;
  }
}
