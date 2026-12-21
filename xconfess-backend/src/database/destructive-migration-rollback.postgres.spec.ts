import { DataSource, MigrationInterface, QueryRunner } from 'typeorm';
import { AddDataProcessingConsentToPrivacySettings1774880000000 } from '../../migrations/1774880000000-AddDataProcessingConsentToPrivacySettings';
import { HashExportDownloadTokens20260723000002 } from '../../migrations/20260723000001-hash-export-download-tokens';
import { AddRoleToUser2025012200000 } from '../../migrations/20250122-add-role-to-user';
import { BackfillDefaultKeyVersion20260725000001 } from '../migrations/20260725000001-backfill-default-key-version';
import {
  describePostgres,
  isolatedName,
  sweepOrphans,
} from '../../test/utils/reliability-postgres';

/**
 * #2541 — rollback behaviour of migrations that rewrite, encrypt or purge
 * user data, executed against fixture rows in a real PostgreSQL schema.
 *
 * Each test builds the pre-migration table shape in its own throwaway schema
 * (search_path is pinned to it, so nothing outside is touched), seeds
 * fixtures, then runs the real migration classes `up` / `down` / `up` and
 * asserts what happens to every row.
 *
 * Runs with PG_INTEGRATION=true (or CI=true + DB_HOST), like the other
 * `*.postgres.spec.ts` / `*.pg.spec.ts` suites.
 */
describePostgres(
  'Destructive data migration rollback on fixtures (#2541)',
  () => {
    let ds: DataSource;
    let schema: string;

    const run = async (
      migration: MigrationInterface,
      direction: 'up' | 'down',
    ) => {
      const qr: QueryRunner = ds.createQueryRunner();
      try {
        await qr.startTransaction();
        await migration[direction](qr);
        await qr.commitTransaction();
      } catch (error) {
        await qr.rollbackTransaction();
        throw error;
      } finally {
        await qr.release();
      }
    };

    const columnsOf = async (table: string): Promise<string[]> =>
      (
        await ds.query(
          `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = $1
         ORDER BY column_name`,
          [table],
        )
      ).map((r: { column_name: string }) => r.column_name);

    beforeEach(async () => {
      schema = isolatedName('reliability');
      ds = new DataSource({
        type: 'postgres',
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT),
        username: process.env.DB_USERNAME,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        schema,
        extra: {
          max: 2,
          options: `-c search_path=${schema} -c statement_timeout=10000`,
        },
      });
      await ds.initialize();
      await sweepOrphans(ds).catch(() => undefined);
      await ds.query(`CREATE SCHEMA "${schema}"`);
    });

    afterEach(async () => {
      if (!ds?.isInitialized) return;
      try {
        await ds.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await ds.destroy();
      }
    });

    describe('AddDataProcessingConsentToPrivacySettings1774880000000', () => {
      const migration =
        new AddDataProcessingConsentToPrivacySettings1774880000000();

      const consentById = async () =>
        Object.fromEntries(
          (
            await ds.query(
              `SELECT id, "privacy_settings" AS ps FROM "user" ORDER BY id`,
            )
          ).map((r: { id: number; ps: Record<string, unknown> }) => [
            r.id,
            r.ps,
          ]),
        );

      beforeEach(async () => {
        await ds.query(`
        CREATE TABLE "user" (
          id serial PRIMARY KEY,
          "privacy_settings" jsonb NOT NULL DEFAULT '{}'::jsonb
        )`);
        await ds.query(`
        INSERT INTO "user" ("privacy_settings") VALUES
          ('{}'::jsonb),
          ('{"isDiscoverable": false}'::jsonb),
          ('{"dataProcessingConsent": false}'::jsonb),
          ('{"dataProcessingConsent": true}'::jsonb)`);
      });

      it('backfills missing consent and leaves existing choices untouched', async () => {
        await run(migration, 'up');

        expect(await consentById()).toEqual({
          1: { dataProcessingConsent: true },
          2: { isDiscoverable: false, dataProcessingConsent: true },
          3: { dataProcessingConsent: false },
          4: { dataProcessingConsent: true },
        });
      });

      it('keeps an opt-out recorded after the migration through rollback and re-run', async () => {
        await run(migration, 'up');
        // A user opts out while the migration is live.
        await ds.query(
          `UPDATE "user" SET "privacy_settings" = '{"dataProcessingConsent": false}'::jsonb WHERE id = 1`,
        );
        const live = await consentById();

        await run(migration, 'down');
        const rolledBack = await consentById();
        expect(rolledBack[1]).toEqual({ dataProcessingConsent: false });
        expect(rolledBack[3]).toEqual({ dataProcessingConsent: false });
        expect(rolledBack[2]).toEqual({ isDiscoverable: false });

        await run(migration, 'up');
        expect(await consentById()).toEqual(live);
      });
    });

    describe('HashExportDownloadTokens20260723000002', () => {
      const migration = new HashExportDownloadTokens20260723000002();
      const issuedHash = 'a'.repeat(64);

      beforeEach(async () => {
        // Shape after AddDownloadTokenToExportRequests20260422000000 plus the
        // legacy plaintext column.
        await ds.query(`
        CREATE TABLE "export_requests" (
          id serial PRIMARY KEY,
          "downloadToken" varchar(255) NULL,
          "downloadTokenHash" varchar(64) NULL,
          "downloadedAt" timestamp NULL
        )`);
        await ds.query(`
        INSERT INTO "export_requests" ("downloadToken", "downloadTokenHash") VALUES
          ('plaintext-token-1', NULL),
          (NULL, '${issuedHash}')`);
      });

      it('purges plaintext tokens, drops their column and keeps issued hashes', async () => {
        await run(migration, 'up');

        expect(await columnsOf('export_requests')).not.toContain(
          'downloadToken',
        );
        expect(
          await ds.query(
            `SELECT id, "downloadTokenHash" AS hash FROM "export_requests" ORDER BY id`,
          ),
        ).toEqual([
          { id: 1, hash: null },
          { id: 2, hash: issuedHash },
        ]);
      });

      it('rollback restores the legacy column empty and keeps every issued link valid', async () => {
        await run(migration, 'up');
        // A link issued while the migration is live.
        await ds.query(
          `UPDATE "export_requests" SET "downloadTokenHash" = '${'b'.repeat(64)}' WHERE id = 1`,
        );

        await run(migration, 'down');

        expect(await columnsOf('export_requests')).toEqual(
          expect.arrayContaining(['downloadToken', 'downloadTokenHash']),
        );
        expect(
          await ds.query(
            `SELECT id, "downloadToken" AS token, "downloadTokenHash" AS hash
           FROM "export_requests" ORDER BY id`,
          ),
        ).toEqual([
          // The purged plaintext is not recoverable without a backup.
          { id: 1, token: null, hash: 'b'.repeat(64) },
          { id: 2, token: null, hash: issuedHash },
        ]);

        // Re-applying is safe after a rollback.
        await run(migration, 'up');
        expect(await columnsOf('export_requests')).not.toContain(
          'downloadToken',
        );
      });
    });

    describe('AddRoleToUser2025012200000', () => {
      const migration = new AddRoleToUser2025012200000();

      beforeEach(async () => {
        await ds.query(`
        CREATE TABLE "user" (
          id serial PRIMARY KEY,
          "isAdmin" boolean NOT NULL DEFAULT false
        )`);
        await ds.query(
          `INSERT INTO "user" ("isAdmin") VALUES (true), (false), (false)`,
        );
      });

      it('round-trips admin flags through up, down and up', async () => {
        await run(migration, 'up');
        expect(await columnsOf('user')).not.toContain('isAdmin');
        expect(
          await ds.query(
            `SELECT id, role::text AS role FROM "user" ORDER BY id`,
          ),
        ).toEqual([
          { id: 1, role: 'admin' },
          { id: 2, role: 'user' },
          { id: 3, role: 'user' },
        ]);

        await run(migration, 'down');
        expect(await columnsOf('user')).not.toContain('role');
        expect(
          await ds.query(`SELECT id, "isAdmin" FROM "user" ORDER BY id`),
        ).toEqual([
          { id: 1, isAdmin: true },
          { id: 2, isAdmin: false },
          { id: 3, isAdmin: false },
        ]);

        await run(migration, 'up');
        expect(
          await ds.query(
            `SELECT id, role::text AS role FROM "user" ORDER BY id`,
          ),
        ).toEqual([
          { id: 1, role: 'admin' },
          { id: 2, role: 'user' },
          { id: 3, role: 'user' },
        ]);
      });
    });

    describe('BackfillDefaultKeyVersion20260725000001', () => {
      it('is forward-only: rollback keeps the backfilled value', async () => {
        const migration = new BackfillDefaultKeyVersion20260725000001();
        await ds.query(`
        CREATE TABLE "anonymous_confessions" (
          id serial PRIMARY KEY,
          "key_version" varchar(16) NULL
        )`);
        await ds.query(
          `INSERT INTO "anonymous_confessions" ("key_version") VALUES (NULL), ('v2')`,
        );

        await run(migration, 'up');
        await run(migration, 'down');

        expect(
          await ds.query(
            `SELECT id, "key_version" AS v FROM "anonymous_confessions" ORDER BY id`,
          ),
        ).toEqual([
          { id: 1, v: 'v1' },
          { id: 2, v: 'v2' },
        ]);
      });
    });
  },
);
