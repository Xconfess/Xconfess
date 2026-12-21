/**
 * Entity ↔ schema drift against real, disposable PostgreSQL databases (#2540).
 *
 *  1. Fixture entities + a migration that builds them exactly → in sync; then
 *     each failure mode is introduced and must be reported precisely.
 *  2. The repository's own migrations, applied to an empty database, must
 *     match the repository's entities except for the documented exceptions.
 *
 * Never touches the configured application database. Runs when
 * PG_INTEGRATION=true, or in CI when DB_HOST is set.
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  Column,
  CreateDateColumn,
  DataSource,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  MigrationInterface,
  PrimaryGeneratedColumn,
  QueryRunner,
} from 'typeorm';
import {
  formatSchemaDriftReport,
  inspectSchemaDrift,
  SchemaDriftException,
} from './schema-drift';
import { SCHEMA_DRIFT_EXCEPTIONS } from './schema-drift.exceptions';
import { inspectMigrationDrift } from './migration-drift';

const shouldRun =
  process.env.PG_INTEGRATION === 'true' ||
  (process.env.CI === 'true' && Boolean(process.env.DB_HOST));
const describePostgres = shouldRun ? describe : describe.skip;

@Entity('sd_owners')
class SdOwner {
  @PrimaryGeneratedColumn('uuid')
  id!: string;
}

@Entity('sd_widgets')
@Index('idx_sd_widgets_status_created', ['status', 'createdAt'])
@Index('idx_sd_widgets_live', ['name'], { where: '"archivedAt" IS NULL' })
class SdWidget {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index('uq_sd_widgets_code', { unique: true })
  @Column({ type: 'varchar', length: 32 })
  code!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ type: 'enum', enum: ['draft', 'live'], enumName: 'sd_widget_status' })
  status!: string;

  @Column({ type: 'numeric', precision: 10, scale: 2, default: 0 })
  price!: string;

  @Column({ type: 'timestamptz', nullable: true })
  archivedAt!: Date | null;

  @CreateDateColumn()
  createdAt!: Date;

  @ManyToOne(() => SdOwner, { nullable: false })
  @JoinColumn({ name: 'owner_id' })
  owner!: SdOwner;
}

class CreateSdSchema1700000000001 implements MigrationInterface {
  name = 'CreateSdSchema1700000000001';
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "sd_owners" ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid())`);
    await queryRunner.query(`CREATE TYPE "sd_widget_status" AS ENUM ('draft', 'live')`);
    await queryRunner.query(`
      CREATE TABLE "sd_widgets" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "code" varchar(32) NOT NULL,
        "name" text NOT NULL,
        "status" "sd_widget_status" NOT NULL,
        "price" numeric(10,2) NOT NULL DEFAULT 0,
        "archivedAt" timestamptz,
        "createdAt" timestamp NOT NULL DEFAULT now(),
        "owner_id" uuid NOT NULL REFERENCES "sd_owners"("id")
      )`);
    await queryRunner.query(`CREATE UNIQUE INDEX "uq_sd_widgets_code" ON "sd_widgets" ("code")`);
    await queryRunner.query(
      `CREATE INDEX "idx_sd_widgets_status_created" ON "sd_widgets" ("status", "createdAt" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_sd_widgets_live" ON "sd_widgets" ("name") WHERE "archivedAt" IS NULL`,
    );
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE "sd_widgets"');
    await queryRunner.query('DROP TYPE "sd_widget_status"');
    await queryRunner.query('DROP TABLE "sd_owners"');
  }
}

function connectionOptions(database: string) {
  return {
    type: 'postgres' as const,
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USERNAME ?? 'postgres',
    password: process.env.DB_PASSWORD ?? 'postgres',
    database,
    synchronize: false,
  };
}

describePostgres('schema drift (disposable PostgreSQL databases)', () => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const fixtureDb = `xconfess_schema_drift_${suffix}`;
  const repoDb = `xconfess_schema_repo_${suffix}`;
  let admin: DataSource;

  beforeAll(async () => {
    admin = new DataSource({ ...connectionOptions(process.env.DB_NAME ?? 'postgres'), entities: [] });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${fixtureDb}"`);
    await admin.query(`CREATE DATABASE "${repoDb}"`);
  });

  afterAll(async () => {
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS "${fixtureDb}" WITH (FORCE)`);
      await admin.query(`DROP DATABASE IF EXISTS "${repoDb}" WITH (FORCE)`);
      await admin.destroy();
    }
  });

  describe('fixture schema', () => {
    let ds: DataSource;

    beforeAll(async () => {
      ds = new DataSource({
        ...connectionOptions(fixtureDb),
        entities: [SdOwner, SdWidget],
        migrations: [CreateSdSchema1700000000001],
      });
      await ds.initialize();
      await ds.runMigrations({ transaction: 'all' });
    });

    afterAll(async () => {
      if (ds?.isInitialized) await ds.destroy();
    });

    it('is in sync when the migration builds exactly what the entities declare', async () => {
      const result = await inspectSchemaDrift(ds);
      expect(result.blocking).toEqual([]);
      expect(result).toMatchObject({ ok: true, tablesChecked: 2 });
    });

    it('fails with a precise report for each kind of drift', async () => {
      // Drops the foreign key too, so owner_id can change type below.
      await ds.query(`DROP TABLE "sd_owners" CASCADE`);
      // Also drops the partial index that references the column.
      await ds.query(`ALTER TABLE "sd_widgets" DROP COLUMN "archivedAt" CASCADE`);
      await ds.query(`ALTER TABLE "sd_widgets" ALTER COLUMN "code" TYPE varchar(16)`);
      await ds.query(`ALTER TABLE "sd_widgets" ALTER COLUMN "price" TYPE numeric(12,4)`);
      await ds.query(`ALTER TABLE "sd_widgets" ALTER COLUMN "name" DROP NOT NULL`);
      await ds.query(`DROP INDEX "uq_sd_widgets_code"`);
      await ds.query(`DROP INDEX "idx_sd_widgets_status_created"`);
      await ds.query(`CREATE INDEX "idx_sd_widgets_created_status" ON "sd_widgets" ("createdAt", "status")`);
      await ds.query(`ALTER TABLE "sd_widgets" ADD COLUMN "legacy_code" int NOT NULL`);
      await ds.query(`ALTER TABLE "sd_widgets" ALTER COLUMN "owner_id" TYPE text`);
      await ds.query(`DROP TYPE IF EXISTS "sd_widget_status_v2"`);
      await ds.query(`CREATE TYPE "sd_widget_status_v2" AS ENUM ('draft')`);
      await ds.query(
        `ALTER TABLE "sd_widgets" ALTER COLUMN "status" TYPE "sd_widget_status_v2" USING "status"::text::"sd_widget_status_v2"`,
      );

      const result = await inspectSchemaDrift(ds);
      expect(result.ok).toBe(false);
      expect(result.blocking).toEqual([
        { kind: 'missing_table', target: 'sd_owners', key: 'missing_table:sd_owners' },
        {
          kind: 'missing_column',
          target: 'sd_widgets.archivedAt',
          key: 'missing_column:sd_widgets.archivedAt',
          expected: 'timestamp with time zone',
        },
        {
          kind: 'type_mismatch',
          target: 'sd_widgets.code',
          key: 'type_mismatch:sd_widgets.code',
          expected: 'character varying(32)',
          actual: 'character varying(16)',
        },
        {
          kind: 'type_mismatch',
          target: 'sd_widgets.owner_id',
          key: 'type_mismatch:sd_widgets.owner_id',
          expected: 'uuid',
          actual: 'text',
        },
        {
          kind: 'type_mismatch',
          target: 'sd_widgets.price',
          key: 'type_mismatch:sd_widgets.price',
          expected: 'numeric(10,2)',
          actual: 'numeric(12,4)',
        },
        {
          kind: 'nullability_mismatch',
          target: 'sd_widgets.name',
          key: 'nullability_mismatch:sd_widgets.name',
          expected: 'NOT NULL',
          actual: 'NULL',
        },
        {
          kind: 'enum_values_missing',
          target: 'sd_widgets.status',
          key: 'enum_values_missing:sd_widgets.status',
          expected: 'live',
          actual: 'draft',
        },
        {
          kind: 'missing_unique',
          target: 'sd_widgets(code)',
          key: 'missing_unique:sd_widgets(code)',
          expected: 'UNIQUE (code)',
        },
        {
          kind: 'missing_index',
          target: 'sd_widgets(name)',
          key: 'missing_index:sd_widgets(name)',
          expected: 'INDEX (name) WHERE "archivedAt" IS NULL',
        },
        {
          kind: 'missing_index',
          target: 'sd_widgets(status,createdAt)',
          key: 'missing_index:sd_widgets(status,createdAt)',
          expected: 'INDEX (status, createdAt)',
        },
        {
          kind: 'unmapped_required_column',
          target: 'sd_widgets.legacy_code',
          key: 'unmapped_required_column:sd_widgets.legacy_code',
          actual: 'integer NOT NULL without default, not mapped by the entity (inserts fail)',
        },
      ]);

      const report = formatSchemaDriftReport(result);
      expect(report).toContain('  - sd_widgets.code — entity: character varying(32); database: character varying(16)');
      expect(report).not.toContain(process.env.DB_PASSWORD ?? 'postgres-password');
      expect(report).not.toContain(fixtureDb);

      // Documented exceptions make the same schema pass...
      const exceptions: SchemaDriftException[] = result.blocking.map((item) => ({
        key: item.key,
        category: 'known-drift',
        reason: 'Fixture drift recorded for this test.',
      }));
      expect(await inspectSchemaDrift(ds, exceptions)).toMatchObject({ ok: true, blocking: [] });

      // ...and an exception for drift that no longer exists fails the check.
      const stale: SchemaDriftException = {
        key: 'missing_column:sd_widgets.never_existed',
        category: 'known-drift',
        reason: 'Fixed long ago; must be removed.',
      };
      expect(await inspectSchemaDrift(ds, [...exceptions, stale])).toMatchObject({
        ok: false,
        blocking: [],
        staleExceptions: [stale],
      });
    });
  });

  describe('repository migrations vs repository entities', () => {
    let ds: DataSource;
    const backendRoot = path.resolve(__dirname, '..', '..');

    beforeAll(async () => {
      ds = new DataSource({
        ...connectionOptions(repoDb),
        entities: [path.join(backendRoot, 'src/**/*.entity.ts')],
        migrations: [
          path.join(backendRoot, 'migrations/[0-9]*.ts'),
          path.join(backendRoot, 'src/migrations/[0-9]*.ts'),
        ],
      });
      await ds.initialize();
    }, 60_000);

    afterAll(async () => {
      if (ds?.isInitialized) await ds.destroy();
    });

    it('applies every migration to an empty database in one transaction', async () => {
      const applied = await ds.runMigrations({ transaction: 'all' });
      expect(applied.length).toBe(ds.migrations.length);
      expect(await inspectMigrationDrift(ds)).toMatchObject({ ok: true, status: 'in_sync' });
    }, 120_000);

    it('matches the entities except for the documented exceptions', async () => {
      const result = await inspectSchemaDrift(ds, SCHEMA_DRIFT_EXCEPTIONS);
      if (!result.ok) {
        // Surface the full, secret-free report in the failure output.
        throw new Error(formatSchemaDriftReport(result));
      }
      expect(result.tablesChecked).toBeGreaterThan(30);
    }, 60_000);
  });
});
