import { QueryRunner } from 'typeorm';
import { AddDataProcessingConsentToPrivacySettings1774880000000 } from '../../migrations/1774880000000-AddDataProcessingConsentToPrivacySettings';
import { HashExportDownloadTokens20260723000002 } from '../../migrations/20260723000001-hash-export-download-tokens';
import { AddRoleToUser2025012200000 } from '../../migrations/20250122-add-role-to-user';
import { BackfillDefaultKeyVersion20260725000001 } from '../migrations/20260725000001-backfill-default-key-version';

/**
 * #2541 — safeguards on migrations that rewrite, encrypt or purge user data.
 *
 * Runs each migration against a recording QueryRunner so the guarantees are
 * enforced on every CI run, including ones without PostgreSQL. The same
 * migrations are executed against real fixture rows in
 * `destructive-migration-rollback.postgres.spec.ts`.
 *
 * Classification and backup/restore steps:
 * docs/transaction-and-migration-rollback.md#destructive-data-migrations
 */
class RecordingQueryRunner {
  public readonly queries: string[] = [];
  public readonly droppedColumns: string[] = [];

  constructor(
    private readonly tables: Set<string>,
    private readonly columns: Set<string> = new Set(),
  ) {}

  async hasTable(table: string): Promise<boolean> {
    return this.tables.has(table);
  }

  async hasColumn(table: string, column: string): Promise<boolean> {
    return this.columns.has(`${table}.${column}`);
  }

  async addColumn(table: string, column: { name: string }): Promise<void> {
    this.columns.add(`${table}.${column.name}`);
  }

  async dropColumn(table: string, column: string): Promise<void> {
    this.droppedColumns.push(`${table}.${column}`);
    this.columns.delete(`${table}.${column}`);
  }

  async query(sql: string): Promise<unknown> {
    const normalised = sql.replace(/\s+/g, ' ').trim();
    this.queries.push(normalised);
    if (normalised.includes('information_schema.columns')) {
      return this.columns.has('user.privacy_settings')
        ? [{ '?column?': 1 }]
        : [];
    }
    return [];
  }

  asQueryRunner(): QueryRunner {
    return this as unknown as QueryRunner;
  }
}

describe('Destructive data migration safeguards (#2541)', () => {
  describe('HashExportDownloadTokens20260723000002 (purges plaintext tokens)', () => {
    const migration = new HashExportDownloadTokens20260723000002();

    it('purges plaintext tokens before dropping their column, keeping the hash column', async () => {
      const qr = new RecordingQueryRunner(new Set(['export_requests']));

      await migration.up(qr.asQueryRunner());

      const purge = qr.queries.findIndex((q) =>
        q.includes('"downloadToken" = NULL'),
      );
      const drop = qr.queries.findIndex((q) =>
        q.includes('DROP COLUMN IF EXISTS "downloadToken"'),
      );
      expect(purge).toBeGreaterThan(-1);
      expect(drop).toBeGreaterThan(purge);
      expect(qr.queries.join('\n')).not.toMatch(
        /DROP COLUMN IF EXISTS "downloadTokenHash"/,
      );
    });

    it('rollback restores only the legacy column and never drops issued token hashes', async () => {
      const qr = new RecordingQueryRunner(new Set(['export_requests']));

      await migration.down(qr.asQueryRunner());

      expect(qr.queries).toEqual([
        'ALTER TABLE "export_requests" ADD COLUMN IF NOT EXISTS "downloadToken" VARCHAR(255) NULL;',
      ]);
      expect(qr.queries.join('\n')).not.toMatch(/downloadTokenHash/);
      expect(qr.queries.join('\n')).not.toMatch(/UPDATE|DELETE/);
    });

    it('does nothing to user data when the table is absent', async () => {
      const qr = new RecordingQueryRunner(new Set());

      await migration.up(qr.asQueryRunner());
      await migration.down(qr.asQueryRunner());

      expect(qr.queries.join('\n')).not.toMatch(/export_requests/);
    });
  });

  describe('AddDataProcessingConsentToPrivacySettings1774880000000 (rewrites privacy settings)', () => {
    const migration =
      new AddDataProcessingConsentToPrivacySettings1774880000000();
    const withColumn = () =>
      new RecordingQueryRunner(
        new Set(['user']),
        new Set(['user.privacy_settings']),
      );

    it('backfills only rows that have no consent value', async () => {
      const qr = withColumn();

      await migration.up(qr.asQueryRunner());

      const update = qr.queries.find((q) => q.startsWith('UPDATE "user"'));
      expect(update).toContain(
        `WHERE "privacy_settings"->'dataProcessingConsent' IS NULL`,
      );
    });

    it('rollback strips only the backfilled `true` value, never an explicit opt-out', async () => {
      const qr = withColumn();

      await migration.down(qr.asQueryRunner());

      const update = qr.queries.find((q) => q.startsWith('UPDATE "user"'));
      expect(update).toContain(
        `WHERE "privacy_settings"->'dataProcessingConsent' = 'true'::jsonb`,
      );
    });

    it('resolves the column in the active schema rather than a hard-coded one', async () => {
      const qr = withColumn();

      await migration.up(qr.asQueryRunner());

      expect(qr.queries[0]).toContain('table_schema = current_schema()');
    });

    it('skips both directions when the column does not exist', async () => {
      const qr = new RecordingQueryRunner(new Set(['user']));

      await migration.up(qr.asQueryRunner());
      await migration.down(qr.asQueryRunner());

      expect(qr.queries.some((q) => q.startsWith('UPDATE'))).toBe(false);
    });
  });

  describe('AddRoleToUser2025012200000 (rewrites isAdmin into role)', () => {
    const migration = new AddRoleToUser2025012200000();

    it('copies admin flags into role before dropping isAdmin', async () => {
      const qr = new RecordingQueryRunner(
        new Set(['user']),
        new Set(['user.isAdmin']),
      );

      await migration.up(qr.asQueryRunner());

      expect(
        qr.queries.some((q) =>
          q.includes(`SET role = 'admin' WHERE "isAdmin" = true`),
        ),
      ).toBe(true);
      expect(qr.droppedColumns).toEqual(['user.isAdmin']);
    });

    it('rollback copies admin roles back to isAdmin before dropping role', async () => {
      const qr = new RecordingQueryRunner(
        new Set(['user']),
        new Set(['user.role']),
      );

      await migration.down(qr.asQueryRunner());

      expect(
        qr.queries.some((q) =>
          q.includes(`SET "isAdmin" = true WHERE role = 'admin'`),
        ),
      ).toBe(true);
      expect(qr.droppedColumns).toEqual(['user.role']);
    });
  });

  describe('BackfillDefaultKeyVersion20260725000001 (rewrites confession key versions)', () => {
    it('is documented forward-only: rollback issues no SQL', async () => {
      const qr = new RecordingQueryRunner(new Set(['anonymous_confessions']));

      await new BackfillDefaultKeyVersion20260725000001().down(
        qr.asQueryRunner(),
      );

      expect(qr.queries).toEqual([]);
    });
  });
});
