import type { DataSource } from 'typeorm';
import type { ColumnMetadata } from 'typeorm/metadata/ColumnMetadata';

/**
 * Entity ↔ schema drift detection (#2540).
 *
 * Compares what the TypeORM entities declare with what the migrations actually
 * built in PostgreSQL. migration-drift.ts answers "were the migrations run?";
 * this module answers "do the migrations build the schema the code expects?".
 *
 * Checked (each finding has a stable key `kind:target` used for exceptions):
 *
 *   missing_table             entity table absent from the schema
 *   missing_column            entity column absent from its table
 *   type_mismatch             base type, array-ness, varchar length or numeric
 *                             precision/scale differ
 *   nullability_mismatch      NULL / NOT NULL differs
 *   enum_values_missing       entity enum values the database enum type lacks
 *   primary_key_mismatch      primary key columns differ
 *   missing_unique            a declared unique constraint/index has no unique
 *                             index on exactly those columns
 *   missing_index             a declared index has no index starting with
 *                             those columns (and the same predicate, if partial)
 *   unmapped_required_column  a NOT NULL column without a default that no
 *                             entity maps, so every insert through TypeORM fails
 *
 * Not checked: column defaults, index names, index sort direction, extra
 * tables/columns/indexes that entities do not declare (migrations add many
 * performance indexes on purpose), views, and foreign keys (covered by
 * MigrationVerificationService.checkForeignKeyIntegrity).
 *
 * Reports contain only table, column, index and type names — never row data,
 * connection details or raw driver errors.
 */

export type SchemaDriftKind =
  | 'missing_table'
  | 'missing_column'
  | 'type_mismatch'
  | 'nullability_mismatch'
  | 'enum_values_missing'
  | 'primary_key_mismatch'
  | 'missing_unique'
  | 'missing_index'
  | 'unmapped_required_column';

export const SCHEMA_DRIFT_KINDS: readonly SchemaDriftKind[] = [
  'missing_table',
  'missing_column',
  'type_mismatch',
  'nullability_mismatch',
  'enum_values_missing',
  'primary_key_mismatch',
  'missing_unique',
  'missing_index',
  'unmapped_required_column',
];

export interface SchemaDriftFinding {
  kind: SchemaDriftKind;
  /** `table`, `table.column` or `table(col_a,col_b)`. */
  target: string;
  /** Stable identifier: `${kind}:${target}`. */
  key: string;
  expected?: string;
  actual?: string;
}

/** A column as the entities describe it, already in PostgreSQL terms. */
export interface ExpectedColumn {
  name: string;
  /** Base type, e.g. `character varying`, `integer`, `enum`. */
  type: string;
  isArray: boolean;
  nullable: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  enumValues?: string[];
}

export interface ExpectedIndex {
  columns: string[];
  unique: boolean;
  where?: string;
}

export interface ExpectedTable {
  name: string;
  columns: ExpectedColumn[];
  primaryKey: string[];
  indexes: ExpectedIndex[];
}

export interface ActualColumn {
  name: string;
  /** Base type without modifiers; `enum` for enum types. */
  type: string;
  isArray: boolean;
  nullable: boolean;
  hasDefault: boolean;
  isGenerated: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  enumValues?: string[];
  /** As shown by format_type, for reports. */
  formatted: string;
}

export interface ActualIndex {
  name: string;
  /** Null entries are expressions. */
  columns: Array<string | null>;
  unique: boolean;
  primary: boolean;
  where?: string;
}

export interface ActualTable {
  name: string;
  columns: ActualColumn[];
  indexes: ActualIndex[];
}

/* ------------------------------------------------------------------------- */
/* Type normalization                                                         */
/* ------------------------------------------------------------------------- */

const TYPE_ALIASES: Record<string, string> = {
  int: 'integer',
  int4: 'integer',
  int2: 'smallint',
  int8: 'bigint',
  serial: 'integer',
  serial4: 'integer',
  smallserial: 'smallint',
  serial2: 'smallint',
  bigserial: 'bigint',
  serial8: 'bigint',
  varchar: 'character varying',
  char: 'character',
  bool: 'boolean',
  decimal: 'numeric',
  float: 'double precision',
  float8: 'double precision',
  float4: 'real',
  timestamp: 'timestamp without time zone',
  timestamptz: 'timestamp with time zone',
  time: 'time without time zone',
  timetz: 'time with time zone',
  varbit: 'bit varying',
  'simple-array': 'text',
  'simple-json': 'text',
  'simple-enum': 'enum',
};

/** Canonical PostgreSQL base type name (lower case, aliases resolved). */
export function canonicalType(type: string): string {
  const base = type
    .trim()
    .toLowerCase()
    .replace(/\[\]$/, '')
    .replace(/\(\s*\d+\s*(,\s*\d+\s*)?\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return TYPE_ALIASES[base] ?? base;
}

function describeType(column: {
  type: string;
  isArray: boolean;
  length?: number;
  precision?: number;
  scale?: number;
}): string {
  let text = column.type;
  if (column.length !== undefined) text += `(${column.length})`;
  else if (column.precision !== undefined)
    text += `(${column.precision}${column.scale !== undefined ? `,${column.scale}` : ''})`;
  return column.isArray ? `${text}[]` : text;
}

const LENGTH_TYPES = new Set(['character varying', 'character', 'bit varying', 'bit']);

/** Normalize a partial-index predicate so equivalent spellings compare equal. */
export function normalizePredicate(where: string): string {
  return where
    .toLowerCase()
    .replace(/::[a-z_ ]+(\[\])?/g, '') // casts pg_get_expr adds
    .replace(/["()\s]/g, '');
}

/* ------------------------------------------------------------------------- */
/* Comparison (pure)                                                          */
/* ------------------------------------------------------------------------- */

function finding(
  kind: SchemaDriftKind,
  target: string,
  expected?: string,
  actual?: string,
): SchemaDriftFinding {
  return {
    kind,
    target,
    key: `${kind}:${target}`,
    ...(expected !== undefined ? { expected } : {}),
    ...(actual !== undefined ? { actual } : {}),
  };
}

function sameSet(a: readonly string[], b: readonly (string | null)[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((column) => set.has(column));
}

/**
 * Compare expected tables with the actual schema. Deterministic: findings are
 * sorted by kind order, then target.
 */
export function compareSchema(
  expected: readonly ExpectedTable[],
  actual: readonly ActualTable[],
): SchemaDriftFinding[] {
  const findings: SchemaDriftFinding[] = [];
  const actualByName = new Map(actual.map((table) => [table.name, table]));

  for (const table of expected) {
    const live = actualByName.get(table.name);
    if (!live) {
      findings.push(finding('missing_table', table.name));
      continue;
    }
    const liveColumns = new Map(live.columns.map((column) => [column.name, column]));

    for (const column of table.columns) {
      const target = `${table.name}.${column.name}`;
      const found = liveColumns.get(column.name);
      if (!found) {
        findings.push(finding('missing_column', target, describeType(column)));
        continue;
      }

      const typeDiffers =
        canonicalType(column.type) !== canonicalType(found.type) ||
        column.isArray !== found.isArray ||
        (column.length !== undefined &&
          LENGTH_TYPES.has(canonicalType(column.type)) &&
          column.length !== found.length) ||
        (column.precision !== undefined && column.precision !== found.precision) ||
        (column.scale !== undefined && column.scale !== found.scale);
      if (typeDiffers) {
        findings.push(
          finding('type_mismatch', target, describeType(column), found.formatted),
        );
      } else if (column.enumValues && found.enumValues) {
        const present = new Set(found.enumValues);
        const missing = column.enumValues.filter((value) => !present.has(value));
        if (missing.length > 0) {
          findings.push(
            finding(
              'enum_values_missing',
              target,
              missing.join(', '),
              found.enumValues.join(', '),
            ),
          );
        }
      }

      if (column.nullable !== found.nullable) {
        findings.push(
          finding(
            'nullability_mismatch',
            target,
            column.nullable ? 'NULL' : 'NOT NULL',
            found.nullable ? 'NULL' : 'NOT NULL',
          ),
        );
      }
    }

    const primary = live.indexes.find((index) => index.primary);
    if (
      table.primaryKey.length > 0 &&
      !sameSet(table.primaryKey, primary?.columns ?? [])
    ) {
      findings.push(
        finding(
          'primary_key_mismatch',
          table.name,
          table.primaryKey.join(','),
          primary ? primary.columns.map((c) => c ?? '<expression>').join(',') : 'none',
        ),
      );
    }

    for (const index of table.indexes) {
      const target = `${table.name}(${index.columns.join(',')})`;
      const wantWhere = index.where ? normalizePredicate(index.where) : undefined;
      const predicateMatches = (candidate: ActualIndex) =>
        wantWhere === undefined
          ? candidate.where === undefined
          : candidate.where !== undefined &&
            normalizePredicate(candidate.where) === wantWhere;

      if (index.unique) {
        const ok = live.indexes.some(
          (candidate) =>
            (candidate.unique || candidate.primary) &&
            sameSet(index.columns, candidate.columns) &&
            predicateMatches(candidate),
        );
        if (!ok) {
          findings.push(
            finding(
              'missing_unique',
              target,
              `UNIQUE (${index.columns.join(', ')})${index.where ? ` WHERE ${index.where}` : ''}`,
            ),
          );
        }
      } else {
        const ok = live.indexes.some(
          (candidate) =>
            index.columns.every(
              (column, position) => candidate.columns[position] === column,
            ) && predicateMatches(candidate),
        );
        if (!ok) {
          findings.push(
            finding(
              'missing_index',
              target,
              `INDEX (${index.columns.join(', ')})${index.where ? ` WHERE ${index.where}` : ''}`,
            ),
          );
        }
      }
    }

    const mapped = new Set(table.columns.map((column) => column.name));
    for (const column of live.columns) {
      if (
        !mapped.has(column.name) &&
        !column.nullable &&
        !column.hasDefault &&
        !column.isGenerated
      ) {
        findings.push(
          finding(
            'unmapped_required_column',
            `${table.name}.${column.name}`,
            undefined,
            `${column.formatted} NOT NULL without default, not mapped by the entity (inserts fail)`,
          ),
        );
      }
    }
  }

  const order = new Map(SCHEMA_DRIFT_KINDS.map((kind, i) => [kind, i]));
  return findings.sort(
    (a, b) =>
      order.get(a.kind)! - order.get(b.kind)! || a.target.localeCompare(b.target),
  );
}

/* ------------------------------------------------------------------------- */
/* Exceptions                                                                 */
/* ------------------------------------------------------------------------- */

export interface SchemaDriftException {
  /** Finding key, `kind:target`, exactly as reported. */
  key: string;
  /**
   * `intentional`: the difference is by design and stays.
   * `known-drift`: pre-existing drift recorded so CI can block new drift;
   * fix it with a migration and delete the entry.
   */
  category: 'intentional' | 'known-drift';
  reason: string;
}

export interface SchemaDriftResult {
  ok: boolean;
  /** Findings not covered by an exception: these fail the check. */
  blocking: SchemaDriftFinding[];
  /** Findings covered by an exception. */
  excepted: Array<SchemaDriftFinding & { exception: SchemaDriftException }>;
  /** Exceptions that matched nothing: the drift was fixed, or the key is wrong. */
  staleExceptions: SchemaDriftException[];
  tablesChecked: number;
}

export function applySchemaDriftExceptions(
  findings: readonly SchemaDriftFinding[],
  exceptions: readonly SchemaDriftException[],
  tablesChecked = 0,
): SchemaDriftResult {
  const byKey = new Map(exceptions.map((exception) => [exception.key, exception]));
  const used = new Set<string>();
  const blocking: SchemaDriftFinding[] = [];
  const excepted: SchemaDriftResult['excepted'] = [];

  for (const item of findings) {
    const exception = byKey.get(item.key);
    if (exception) {
      used.add(item.key);
      excepted.push({ ...item, exception });
    } else {
      blocking.push(item);
    }
  }
  const staleExceptions = exceptions.filter((exception) => !used.has(exception.key));
  return {
    ok: blocking.length === 0 && staleExceptions.length === 0,
    blocking,
    excepted,
    staleExceptions,
    tablesChecked,
  };
}

/** Problems with the exceptions list itself (duplicates, malformed keys, no reason). */
export function validateSchemaDriftExceptions(
  exceptions: readonly SchemaDriftException[],
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const keyPattern = new RegExp(`^(${SCHEMA_DRIFT_KINDS.join('|')}):\\S+$`);
  for (const exception of exceptions) {
    if (seen.has(exception.key)) problems.push(`duplicate exception: ${exception.key}`);
    seen.add(exception.key);
    if (!keyPattern.test(exception.key)) problems.push(`malformed exception key: ${exception.key}`);
    if (!exception.reason || exception.reason.trim().length < 10)
      problems.push(`exception needs a reason: ${exception.key}`);
    if (!['intentional', 'known-drift'].includes(exception.category))
      problems.push(`unknown exception category: ${exception.key}`);
  }
  return problems;
}

/* ------------------------------------------------------------------------- */
/* Report                                                                     */
/* ------------------------------------------------------------------------- */

export const SCHEMA_DRIFT_HINTS: Record<SchemaDriftKind, string> = {
  missing_table: 'add a migration that creates the table',
  missing_column: 'add a migration that adds the column',
  type_mismatch: 'add a migration that alters the column type, or fix the entity type',
  nullability_mismatch: 'add a migration that sets/drops NOT NULL, or fix the entity `nullable` option',
  enum_values_missing: 'add a migration with ALTER TYPE ... ADD VALUE',
  primary_key_mismatch: 'add a migration that fixes the primary key, or fix the entity',
  missing_unique: 'add a migration that creates the unique index/constraint',
  missing_index: 'add a migration that creates the index',
  unmapped_required_column: 'map the column on the entity, give it a default, or make it nullable',
};

function describeFinding(item: SchemaDriftFinding): string {
  const detail =
    item.expected !== undefined && item.actual !== undefined
      ? ` — entity: ${item.expected}; database: ${item.actual}`
      : item.expected !== undefined
        ? ` — entity: ${item.expected}`
        : item.actual !== undefined
          ? ` — database: ${item.actual}`
          : '';
  return `${item.target}${detail}`;
}

/** Human-readable, secret-free report for the CLI and CI logs. */
export function formatSchemaDriftReport(result: SchemaDriftResult): string {
  const lines = [
    `Schema drift: ${result.ok ? 'in sync' : 'DRIFT DETECTED'} (${result.tablesChecked} entity tables checked)`,
    `  blocking: ${result.blocking.length}, excepted: ${result.excepted.length}, stale exceptions: ${result.staleExceptions.length}`,
  ];
  for (const kind of SCHEMA_DRIFT_KINDS) {
    const items = result.blocking.filter((item) => item.kind === kind);
    if (items.length === 0) continue;
    lines.push('', `${kind} (${items.length}) — fix: ${SCHEMA_DRIFT_HINTS[kind]}`);
    for (const item of items) lines.push(`  - ${describeFinding(item)}`);
  }
  if (result.staleExceptions.length > 0) {
    lines.push(
      '',
      `stale exceptions (${result.staleExceptions.length}) — the drift is gone or the key is wrong; delete these entries from src/database/schema-drift.exceptions.ts:`,
    );
    for (const exception of result.staleExceptions) lines.push(`  - ${exception.key}`);
  }
  if (result.blocking.length > 0) {
    lines.push(
      '',
      'If a difference is intended, add { key, category: "intentional", reason } to src/database/schema-drift.exceptions.ts.',
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------------- */
/* Readers                                                                    */
/* ------------------------------------------------------------------------- */

function expectedColumn(
  dataSource: DataSource,
  column: ColumnMetadata,
): ExpectedColumn {
  const normalized = dataSource.driver.normalizeType(column);
  const type = canonicalType(normalized);
  const length =
    column.length !== undefined && column.length !== '' && LENGTH_TYPES.has(type)
      ? Number(column.length)
      : undefined;
  const enumValues =
    type === 'enum' && column.enum
      ? column.enum.map((value) => String(value))
      : undefined;
  return {
    name: column.databaseName,
    type,
    isArray: Boolean(column.isArray),
    nullable: column.isNullable,
    ...(length !== undefined && Number.isFinite(length) ? { length } : {}),
    ...(column.precision !== undefined && column.precision !== null
      ? { precision: column.precision }
      : {}),
    ...(column.scale !== undefined && column.scale !== null ? { scale: column.scale } : {}),
    ...(enumValues ? { enumValues } : {}),
  };
}

/** Expected schema from the DataSource's entity metadata (views skipped). */
export function expectedSchemaFromMetadata(dataSource: DataSource): ExpectedTable[] {
  const tables = new Map<string, ExpectedTable>();

  for (const entity of dataSource.entityMetadatas) {
    if (entity.tableType === 'view') continue;
    const table =
      tables.get(entity.tableName) ??
      ({ name: entity.tableName, columns: [], primaryKey: [], indexes: [] } as ExpectedTable);
    tables.set(entity.tableName, table);

    const known = new Set(table.columns.map((column) => column.name));
    for (const column of entity.columns) {
      // `isVirtual` marks relation join columns (no @Column of their own); they
      // are real database columns. Only @VirtualColumn properties are computed.
      if (column.isVirtualProperty) continue;
      if (known.has(column.databaseName)) continue;
      known.add(column.databaseName);
      table.columns.push(expectedColumn(dataSource, column));
    }

    for (const column of entity.primaryColumns) {
      if (!table.primaryKey.includes(column.databaseName))
        table.primaryKey.push(column.databaseName);
    }

    const indexKeys = new Set(
      table.indexes.map((index) => `${index.unique}:${index.columns.join(',')}:${index.where ?? ''}`),
    );
    const addIndex = (index: ExpectedIndex) => {
      const key = `${index.unique}:${index.columns.join(',')}:${index.where ?? ''}`;
      if (index.columns.length === 0 || indexKeys.has(key)) return;
      indexKeys.add(key);
      table.indexes.push(index);
    };
    for (const index of entity.indices) {
      if (index.isSpatial || index.isFulltext) continue;
      addIndex({
        columns: index.columns.map((column) => column.databaseName),
        unique: index.isUnique,
        ...(index.where ? { where: index.where } : {}),
      });
    }
    for (const unique of entity.uniques) {
      addIndex({
        columns: unique.columns.map((column) => column.databaseName),
        unique: true,
      });
    }
  }

  return [...tables.values()].sort((a, b) => a.name.localeCompare(b.name));
}

interface CatalogColumnRow {
  table_name: string;
  column_name: string;
  formatted: string;
  type_name: string;
  type_kind: string;
  element_type_name: string | null;
  element_type_kind: string | null;
  type_modifier: number;
  not_null: boolean;
  has_default: boolean;
  is_generated: boolean;
  enum_values: string[] | null;
}

interface CatalogIndexRow {
  table_name: string;
  index_name: string;
  columns: Array<string | null>;
  is_unique: boolean;
  is_primary: boolean;
  predicate: string | null;
}

function parseModifiers(formatted: string): {
  length?: number;
  precision?: number;
  scale?: number;
} {
  const match = formatted.match(/\((\d+)(?:,(\d+))?\)/);
  if (!match) return {};
  const first = Number(match[1]);
  const second = match[2] !== undefined ? Number(match[2]) : undefined;
  const base = canonicalType(formatted);
  if (LENGTH_TYPES.has(base)) return { length: first };
  if (base === 'numeric') return { precision: first, ...(second !== undefined ? { scale: second } : {}) };
  return {};
}

/** pg returns arrays of names as `{a,b}` strings for some column types. */
function asArray<T>(value: T[] | string | null): T[] {
  if (value === null) return [];
  if (Array.isArray(value)) return value;
  return value
    .replace(/^\{|\}$/g, '')
    .split(',')
    .filter((part) => part.length > 0)
    .map((part) => (part === 'NULL' ? null : part.replace(/^"|"$/g, ''))) as T[];
}

/** Read tables, columns and indexes of one schema from the PostgreSQL catalogs. */
export async function readActualSchema(
  dataSource: DataSource,
  schema = 'public',
): Promise<ActualTable[]> {
  const columnRows = await dataSource.query<CatalogColumnRow[]>(
    `
      SELECT cls.relname AS table_name,
             att.attname AS column_name,
             format_type(att.atttypid, att.atttypmod) AS formatted,
             typ.typname AS type_name,
             typ.typtype AS type_kind,
             elem.typname AS element_type_name,
             elem.typtype AS element_type_kind,
             att.atttypmod AS type_modifier,
             att.attnotnull AS not_null,
             att.atthasdef AS has_default,
             (att.attidentity <> '' OR att.attgenerated <> '') AS is_generated,
             (
               SELECT array_agg(enm.enumlabel::text ORDER BY enm.enumsortorder)
               FROM pg_enum enm
               WHERE enm.enumtypid = COALESCE(elem.oid, typ.oid)
             ) AS enum_values
      FROM pg_attribute att
      JOIN pg_class cls ON cls.oid = att.attrelid
      JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
      JOIN pg_type typ ON typ.oid = att.atttypid
      LEFT JOIN pg_type elem ON elem.oid = typ.typelem AND typ.typcategory = 'A'
      WHERE nsp.nspname = $1
        AND cls.relkind IN ('r', 'p')
        AND att.attnum > 0
        AND NOT att.attisdropped
      ORDER BY cls.relname, att.attnum
    `,
    [schema],
  );

  const indexRows = await dataSource.query<CatalogIndexRow[]>(
    `
      SELECT tbl.relname AS table_name,
             idx.relname AS index_name,
             ARRAY(
               SELECT att.attname::text
               FROM unnest(ind.indkey::int2[]) WITH ORDINALITY AS key(attnum, ordinality)
               LEFT JOIN pg_attribute att
                 ON att.attrelid = tbl.oid AND att.attnum = key.attnum AND key.attnum > 0
               WHERE key.ordinality <= ind.indnkeyatts
               ORDER BY key.ordinality
             ) AS columns,
             ind.indisunique AS is_unique,
             ind.indisprimary AS is_primary,
             pg_get_expr(ind.indpred, ind.indrelid) AS predicate
      FROM pg_index ind
      JOIN pg_class tbl ON tbl.oid = ind.indrelid
      JOIN pg_class idx ON idx.oid = ind.indexrelid
      JOIN pg_namespace nsp ON nsp.oid = tbl.relnamespace
      WHERE nsp.nspname = $1 AND ind.indisvalid
      ORDER BY tbl.relname, idx.relname
    `,
    [schema],
  );

  const tables = new Map<string, ActualTable>();
  const tableFor = (name: string) => {
    let table = tables.get(name);
    if (!table) {
      table = { name, columns: [], indexes: [] };
      tables.set(name, table);
    }
    return table;
  };

  for (const row of columnRows) {
    const isArray = row.element_type_name !== null;
    const kind = isArray ? row.element_type_kind : row.type_kind;
    const formatted = row.formatted;
    const type =
      kind === 'e' ? 'enum' : canonicalType(formatted.replace(/\[\]$/, ''));
    const enumValues = kind === 'e' ? asArray<string>(row.enum_values) : undefined;
    tableFor(row.table_name).columns.push({
      name: row.column_name,
      type,
      isArray,
      nullable: !row.not_null,
      hasDefault: row.has_default,
      isGenerated: row.is_generated,
      formatted,
      ...parseModifiers(formatted),
      ...(enumValues ? { enumValues } : {}),
    });
  }

  for (const row of indexRows) {
    tableFor(row.table_name).indexes.push({
      name: row.index_name,
      columns: asArray<string | null>(row.columns),
      unique: row.is_unique,
      primary: row.is_primary,
      ...(row.predicate ? { where: row.predicate } : {}),
    });
  }

  return [...tables.values()];
}

/**
 * Full check against an initialized DataSource: entity metadata vs. the live
 * schema, with exceptions applied.
 */
export async function inspectSchemaDrift(
  dataSource: DataSource,
  exceptions: readonly SchemaDriftException[] = [],
  schema = 'public',
): Promise<SchemaDriftResult> {
  const expected = expectedSchemaFromMetadata(dataSource);
  const actual = await readActualSchema(dataSource, schema);
  return applySchemaDriftExceptions(
    compareSchema(expected, actual),
    exceptions,
    expected.length,
  );
}
