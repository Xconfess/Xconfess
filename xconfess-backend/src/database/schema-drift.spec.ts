import {
  Column,
  CreateDateColumn,
  DataSource,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import {
  ActualTable,
  applySchemaDriftExceptions,
  canonicalType,
  compareSchema,
  ExpectedTable,
  expectedSchemaFromMetadata,
  formatSchemaDriftReport,
  normalizePredicate,
  SCHEMA_DRIFT_KINDS,
  validateSchemaDriftExceptions,
} from './schema-drift';
import { SCHEMA_DRIFT_EXCEPTIONS } from './schema-drift.exceptions';

const expectedWidgets = (): ExpectedTable => ({
  name: 'widgets',
  primaryKey: ['id'],
  columns: [
    { name: 'id', type: 'uuid', isArray: false, nullable: false },
    { name: 'name', type: 'character varying', isArray: false, nullable: false, length: 32 },
    { name: 'note', type: 'text', isArray: true, nullable: true },
    { name: 'price', type: 'numeric', isArray: false, nullable: false, precision: 10, scale: 2 },
    {
      name: 'status',
      type: 'enum',
      isArray: false,
      nullable: false,
      enumValues: ['draft', 'live'],
    },
  ],
  indexes: [
    { columns: ['name'], unique: true },
    { columns: ['status', 'price'], unique: false },
    { columns: ['note'], unique: false, where: '"note" IS NOT NULL' },
  ],
});

const actualWidgets = (): ActualTable => ({
  name: 'widgets',
  columns: [
    { name: 'id', type: 'uuid', isArray: false, nullable: false, hasDefault: true, isGenerated: false, formatted: 'uuid' },
    { name: 'name', type: 'character varying', isArray: false, nullable: false, hasDefault: false, isGenerated: false, length: 32, formatted: 'character varying(32)' },
    { name: 'note', type: 'text', isArray: true, nullable: true, hasDefault: false, isGenerated: false, formatted: 'text[]' },
    { name: 'price', type: 'numeric', isArray: false, nullable: false, hasDefault: false, isGenerated: false, precision: 10, scale: 2, formatted: 'numeric(10,2)' },
    { name: 'status', type: 'enum', isArray: false, nullable: false, hasDefault: true, isGenerated: false, enumValues: ['draft', 'live', 'archived'], formatted: 'widgets_status_enum' },
  ],
  indexes: [
    { name: 'pk', columns: ['id'], unique: true, primary: true },
    { name: 'uq_name', columns: ['name'], unique: true, primary: false },
    // A longer index starting with the declared columns serves the same queries.
    { name: 'idx_status_price_id', columns: ['status', 'price', 'id'], unique: false, primary: false },
    { name: 'idx_note', columns: ['note'], unique: false, primary: false, where: '(note IS NOT NULL)' },
  ],
});

describe('schema drift comparison (#2540)', () => {
  it('reports nothing when the schema matches the entities', () => {
    expect(compareSchema([expectedWidgets()], [actualWidgets()])).toEqual([]);
  });

  it('reports a missing table', () => {
    expect(compareSchema([expectedWidgets()], [])).toEqual([
      { kind: 'missing_table', target: 'widgets', key: 'missing_table:widgets' },
    ]);
  });

  it('reports a missing column with the declared type', () => {
    const actual = actualWidgets();
    actual.columns = actual.columns.filter((c) => c.name !== 'name');
    actual.indexes = actual.indexes.filter((i) => i.name !== 'uq_name');
    expect(compareSchema([expectedWidgets()], [actual])).toEqual([
      {
        kind: 'missing_column',
        target: 'widgets.name',
        key: 'missing_column:widgets.name',
        expected: 'character varying(32)',
      },
      {
        kind: 'missing_unique',
        target: 'widgets(name)',
        key: 'missing_unique:widgets(name)',
        expected: 'UNIQUE (name)',
      },
    ]);
  });

  it.each([
    ['base type', { type: 'integer', formatted: 'integer' }, 'name', 'character varying(32)', 'integer'],
    ['varchar length', { length: 16, formatted: 'character varying(16)' }, 'name', 'character varying(32)', 'character varying(16)'],
    ['array-ness', { isArray: false, formatted: 'text' }, 'note', 'text[]', 'text'],
    ['numeric scale', { scale: 4, formatted: 'numeric(10,4)' }, 'price', 'numeric(10,2)', 'numeric(10,4)'],
  ])('reports type drift in %s', (_label, change, column, expected, actual) => {
    const live = actualWidgets();
    Object.assign(live.columns.find((c) => c.name === column)!, change);
    expect(compareSchema([expectedWidgets()], [live])).toEqual([
      {
        kind: 'type_mismatch',
        target: `widgets.${column}`,
        key: `type_mismatch:widgets.${column}`,
        expected,
        actual,
      },
    ]);
  });

  it('reports nullability drift in both directions', () => {
    const live = actualWidgets();
    live.columns.find((c) => c.name === 'name')!.nullable = true;
    live.columns.find((c) => c.name === 'note')!.nullable = false;
    expect(compareSchema([expectedWidgets()], [live])).toEqual([
      expect.objectContaining({
        key: 'nullability_mismatch:widgets.name',
        expected: 'NOT NULL',
        actual: 'NULL',
      }),
      expect.objectContaining({
        key: 'nullability_mismatch:widgets.note',
        expected: 'NULL',
        actual: 'NOT NULL',
      }),
    ]);
  });

  it('reports enum values the database type lacks, but not extra ones', () => {
    const live = actualWidgets();
    live.columns.find((c) => c.name === 'status')!.enumValues = ['draft'];
    expect(compareSchema([expectedWidgets()], [live])).toEqual([
      expect.objectContaining({
        key: 'enum_values_missing:widgets.status',
        expected: 'live',
        actual: 'draft',
      }),
    ]);
  });

  it('reports a primary key on different columns', () => {
    const live = actualWidgets();
    live.indexes[0] = { ...live.indexes[0], columns: ['name'] };
    expect(compareSchema([expectedWidgets()], [live])).toEqual([
      expect.objectContaining({
        key: 'primary_key_mismatch:widgets',
        expected: 'id',
        actual: 'name',
      }),
    ]);
  });

  it('requires unique indexes to be unique and indexes to keep their column order', () => {
    const live = actualWidgets();
    live.indexes.find((i) => i.name === 'uq_name')!.unique = false;
    live.indexes.find((i) => i.name === 'idx_status_price_id')!.columns = ['price', 'status'];
    expect(compareSchema([expectedWidgets()], [live]).map((f) => f.key)).toEqual([
      'missing_unique:widgets(name)',
      'missing_index:widgets(status,price)',
    ]);
  });

  it('matches partial indexes by predicate and does not accept a partial index for a full one', () => {
    const live = actualWidgets();
    live.indexes.find((i) => i.name === 'idx_note')!.where = '(note IS NULL)';
    live.indexes.find((i) => i.name === 'uq_name')!.where = '(name IS NOT NULL)';
    expect(compareSchema([expectedWidgets()], [live]).map((f) => f.key)).toEqual([
      'missing_unique:widgets(name)',
      'missing_index:widgets(note)',
    ]);
  });

  it('reports NOT NULL columns without a default that no entity maps', () => {
    const live = actualWidgets();
    live.columns.push(
      { name: 'legacy', type: 'integer', isArray: false, nullable: false, hasDefault: false, isGenerated: false, formatted: 'integer' },
      // Not drift: nullable, defaulted or generated columns do not break inserts.
      { name: 'optional', type: 'integer', isArray: false, nullable: true, hasDefault: false, isGenerated: false, formatted: 'integer' },
      { name: 'defaulted', type: 'integer', isArray: false, nullable: false, hasDefault: true, isGenerated: false, formatted: 'integer' },
      { name: 'identity', type: 'integer', isArray: false, nullable: false, hasDefault: false, isGenerated: true, formatted: 'integer' },
    );
    expect(compareSchema([expectedWidgets()], [live])).toEqual([
      expect.objectContaining({
        key: 'unmapped_required_column:widgets.legacy',
        actual: expect.stringContaining('integer NOT NULL without default'),
      }),
    ]);
  });

  it('ignores tables, columns and indexes the entities do not declare', () => {
    const live = actualWidgets();
    live.indexes.push({ name: 'idx_extra', columns: ['price'], unique: false, primary: false });
    expect(
      compareSchema([expectedWidgets()], [live, { name: 'migrations', columns: [], indexes: [] }]),
    ).toEqual([]);
  });

  it('sorts findings by kind, then target', () => {
    const findings = compareSchema(
      [expectedWidgets(), { ...expectedWidgets(), name: 'a_missing' }],
      [{ ...actualWidgets(), columns: actualWidgets().columns.slice(1) }],
    );
    const kinds = findings.map((f) => SCHEMA_DRIFT_KINDS.indexOf(f.kind));
    expect(kinds).toEqual([...kinds].sort((a, b) => a - b));
    expect(findings[0].key).toBe('missing_table:a_missing');
  });
});

describe('type and predicate normalization', () => {
  it.each([
    ['int4', 'integer'],
    ['varchar', 'character varying'],
    ['character varying(255)', 'character varying'],
    ['timestamptz', 'timestamp with time zone'],
    ['timestamp(6) without time zone', 'timestamp without time zone'],
    ['numeric(10,2)', 'numeric'],
    ['decimal', 'numeric'],
    ['bool', 'boolean'],
    ['simple-json', 'text'],
    ['integer[]', 'integer'],
  ])('%s → %s', (input, output) => {
    expect(canonicalType(input)).toBe(output);
  });

  it('treats pg_get_expr output and entity predicates as equal', () => {
    expect(normalizePredicate('(("deletedAt" IS NULL) AND (status = \'live\'::text))')).toBe(
      normalizePredicate('"deletedAt" IS NULL AND status = \'live\''),
    );
  });
});

describe('schema drift exceptions', () => {
  const findings = compareSchema([expectedWidgets()], []);

  it('moves excepted findings out of the blocking list', () => {
    const result = applySchemaDriftExceptions(findings, [
      { key: 'missing_table:widgets', category: 'known-drift', reason: 'Fixture drift kept for this test.' },
    ]);
    expect(result).toMatchObject({ ok: true, blocking: [], staleExceptions: [] });
    expect(result.excepted).toHaveLength(1);
  });

  it('fails on exceptions that no longer match, so fixed drift cannot come back unnoticed', () => {
    const stale = { key: 'missing_column:widgets.gone', category: 'known-drift' as const, reason: 'Fixed in a later migration.' };
    const result = applySchemaDriftExceptions([], [stale]);
    expect(result).toMatchObject({ ok: false, staleExceptions: [stale] });
  });

  it('rejects malformed, duplicate and unexplained exceptions', () => {
    expect(
      validateSchemaDriftExceptions([
        { key: 'missing_table:widgets', category: 'intentional', reason: 'Long enough reason.' },
        { key: 'missing_table:widgets', category: 'intentional', reason: 'Long enough reason.' },
        { key: 'not_a_kind:widgets', category: 'intentional', reason: 'Long enough reason.' },
        { key: 'missing_index:widgets(a)', category: 'known-drift', reason: '' },
        { key: 'missing_index:widgets(b)', category: 'maybe' as never, reason: 'Long enough reason.' },
      ]),
    ).toEqual([
      'duplicate exception: missing_table:widgets',
      'malformed exception key: not_a_kind:widgets',
      'exception needs a reason: missing_index:widgets(a)',
      'unknown exception category: missing_index:widgets(b)',
    ]);
  });

  it('keeps the checked-in exceptions list valid', () => {
    expect(validateSchemaDriftExceptions(SCHEMA_DRIFT_EXCEPTIONS)).toEqual([]);
  });
});

describe('schema drift report', () => {
  it('names each finding with entity and database values and a fix', () => {
    const live = actualWidgets();
    live.columns.find((c) => c.name === 'name')!.length = 16;
    live.columns.find((c) => c.name === 'name')!.formatted = 'character varying(16)';
    const result = applySchemaDriftExceptions(
      compareSchema([expectedWidgets()], [live]),
      [{ key: 'missing_table:old', category: 'known-drift', reason: 'Was fixed; entry is stale.' }],
      1,
    );
    const report = formatSchemaDriftReport(result);
    expect(report).toContain('Schema drift: DRIFT DETECTED (1 entity tables checked)');
    expect(report).toContain(
      '  - widgets.name — entity: character varying(32); database: character varying(16)',
    );
    expect(report).toContain('type_mismatch (1) — fix: add a migration that alters the column type');
    expect(report).toContain('stale exceptions (1)');
    expect(report).toContain('  - missing_table:old');
  });

  it('carries only schema names, never connection details', () => {
    const previous = process.env.DB_PASSWORD;
    process.env.DB_PASSWORD = 'drift-report-secret';
    try {
      const report = formatSchemaDriftReport(
        applySchemaDriftExceptions(compareSchema([expectedWidgets()], []), []),
      );
      expect(report).not.toContain('drift-report-secret');
      expect(report).not.toMatch(/postgres(ql)?:\/\//);
    } finally {
      process.env.DB_PASSWORD = previous;
    }
  });
});

describe('expected schema from entity metadata', () => {
  @Entity('drift_owners')
  class DriftOwner {
    @PrimaryGeneratedColumn('uuid')
    id!: string;
  }

  @Entity('drift_items')
  @Unique(['code', 'ownerRef'])
  @Index(['status', 'createdAt'])
  @Index('idx_drift_items_live', ['label'], { where: '"deletedAt" IS NULL' })
  class DriftItem {
    @PrimaryGeneratedColumn()
    id!: number;

    @Column({ type: 'varchar', length: 40 })
    code!: string;

    @Column({ name: 'owner_ref', type: 'int' })
    ownerRef!: number;

    @Column({ type: 'enum', enum: ['new', 'done'] })
    status!: string;

    @Column({ type: 'decimal', precision: 12, scale: 3, nullable: true })
    amount!: string | null;

    @Column({ type: 'text', array: true, default: '{}' })
    label!: string[];

    @Column({ type: 'timestamptz', nullable: true })
    deletedAt!: Date | null;

    @CreateDateColumn()
    createdAt!: Date;

    // No @Column for the foreign key: TypeORM marks the join column virtual.
    @ManyToOne(() => DriftOwner, { nullable: false })
    @JoinColumn({ name: 'owner_id' })
    owner!: DriftOwner;
  }

  it('translates columns, keys and indexes into PostgreSQL terms', async () => {
    const ds = new DataSource({ type: 'postgres', entities: [DriftOwner, DriftItem] });
    await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
    const items = expectedSchemaFromMetadata(ds).find((t) => t.name === 'drift_items')!;

    expect(items.primaryKey).toEqual(['id']);
    expect(Object.fromEntries(items.columns.map((c) => [c.name, c]))).toEqual({
      id: { name: 'id', type: 'integer', isArray: false, nullable: false },
      code: { name: 'code', type: 'character varying', isArray: false, nullable: false, length: 40 },
      owner_ref: { name: 'owner_ref', type: 'integer', isArray: false, nullable: false },
      status: { name: 'status', type: 'enum', isArray: false, nullable: false, enumValues: ['new', 'done'] },
      amount: { name: 'amount', type: 'numeric', isArray: false, nullable: true, precision: 12, scale: 3 },
      label: { name: 'label', type: 'text', isArray: true, nullable: false },
      deletedAt: { name: 'deletedAt', type: 'timestamp with time zone', isArray: false, nullable: true },
      createdAt: { name: 'createdAt', type: 'timestamp without time zone', isArray: false, nullable: false },
      owner_id: { name: 'owner_id', type: 'uuid', isArray: false, nullable: false },
    });
    expect(items.indexes).toEqual(
      expect.arrayContaining([
        { columns: ['status', 'createdAt'], unique: false },
        { columns: ['label'], unique: false, where: '"deletedAt" IS NULL' },
        { columns: ['code', 'owner_ref'], unique: true },
      ]),
    );
  });
});
