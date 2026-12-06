import type {
  Column,
  Constraint,
  DatabaseSummary,
  DbInfo,
  ForeignKey,
  IncomingReference,
  Index,
  RelKind,
  TableMeta,
  TableRef,
} from '../shared/types.js';
import { queryObjects, type DbContext } from './client.js';
import { UserError } from './errors.js';
import { qualified, quoteIdent, quoteLiteral } from './sql.js';

export const SYSTEM_DATABASES = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);

/** Like pg_size_pretty: 8192 → "8192 bytes", 16384 → "16 kB". */
export function prettySize(bytes: number): string {
  const units = ['bytes', 'kB', 'MB', 'GB', 'TB', 'PB'];
  let n = bytes;
  let i = 0;
  while (Math.abs(n) >= 10 * 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${Math.round(n)} ${units[i]}`;
}

export interface ServerFlavor {
  mariadb: boolean;
  /** e.g. 80036 for 8.0.36, 110402 for MariaDB 11.4.2. */
  version: number;
}

const flavors = new WeakMap<object, Promise<ServerFlavor>>();

/** MySQL or MariaDB, and which version: some catalog details differ. Cached per pool. */
export function serverFlavor(ctx: DbContext): Promise<ServerFlavor> {
  let f = flavors.get(ctx.pool);
  if (!f) {
    f = queryObjects<{ v: string }>(ctx.pool, 'SELECT VERSION() AS v').then(([r]) => {
      const v = r?.v ?? '';
      const [maj = 0, min = 0, patch = 0] = (/^(\d+)\.(\d+)\.(\d+)/.exec(v) ?? []).slice(1).map(Number);
      return { mariadb: /mariadb/i.test(v), version: maj * 10000 + min * 100 + patch };
    });
    f.catch(() => flavors.delete(ctx.pool));
    flavors.set(ctx.pool, f);
  }
  return f;
}

export async function getInfo(ctx: DbContext): Promise<DbInfo> {
  const [r] = await queryObjects<{
    version: string;
    comment: string | null;
    database: string | null;
    user: string;
    size: string | null;
    host: string | null;
    port: string | null;
  }>(
    ctx.pool,
    `SELECT VERSION() AS version, @@version_comment AS comment, DATABASE() AS \`database\`, CURRENT_USER() AS user,
            (SELECT SUM(data_length + index_length) FROM information_schema.tables WHERE table_schema = DATABASE()) AS size,
            @@hostname AS host, @@port AS port`,
  );
  const flavor = /mariadb/i.test(`${r!.version} ${r!.comment ?? ''}`) ? 'MariaDB' : 'MySQL';
  return {
    version: r!.version,
    flavor,
    database: r!.database ?? '',
    user: r!.user,
    size: prettySize(Number(r!.size ?? 0)),
    host: r!.host,
    port: r!.port ? Number(r!.port) : null,
    readonly: ctx.readonly,
  };
}

/** Databases on this server the current user can see. */
export async function listDatabases(ctx: DbContext): Promise<DatabaseSummary[]> {
  const rows = await queryObjects<{ name: string; size: string | null }>(
    ctx.pool,
    `SELECT s.schema_name AS name, t.size
     FROM information_schema.schemata s
     LEFT JOIN (SELECT table_schema, SUM(data_length + index_length) AS size
                FROM information_schema.tables GROUP BY table_schema) t ON t.table_schema = s.schema_name
     ORDER BY s.schema_name`,
  );
  return rows.map((r) => ({
    name: r.name,
    size: prettySize(Number(r.size ?? 0)),
    system: SYSTEM_DATABASES.has(r.name.toLowerCase()),
  }));
}

export async function listTables(ctx: DbContext): Promise<TableRef[]> {
  const rows = await queryObjects<{ name: string; type: string }>(
    ctx.pool,
    `SELECT table_name AS name, table_type AS type FROM information_schema.tables
     WHERE table_schema = ? ORDER BY table_name`,
    [ctx.database],
  );
  return rows.map((r) => ({ schema: ctx.database, name: r.name, kind: relKind(r.type) }));
}

export const relKind = (tableType: string): RelKind => (/VIEW/i.test(tableType) ? 'v' : 'r');

const CATEGORY: Record<string, string> = {};
for (const t of 'tinyint smallint mediumint int integer bigint decimal numeric float double real bit'.split(' '))
  CATEGORY[t] = 'N';
for (const t of 'char varchar tinytext text mediumtext longtext'.split(' ')) CATEGORY[t] = 'S';
for (const t of 'date datetime timestamp time year'.split(' ')) CATEGORY[t] = 'D';
for (const t of 'binary varbinary tinyblob blob mediumblob longblob'.split(' ')) CATEGORY[t] = 'B';
for (const t of 'geometry point linestring polygon multipoint multilinestring multipolygon geometrycollection geomcollection'.split(
  ' ',
))
  CATEGORY[t] = 'G';
CATEGORY.enum = 'E';
CATEGORY.set = 'T';
CATEGORY.json = 'J';

export const typeCategory = (dataType: string): string => CATEGORY[dataType.toLowerCase()] ?? 'X';

/** enum('a','it''s') → ['a', "it's"] */
export function parseEnumValues(columnType: string): string[] | null {
  const m = /^(?:enum|set)\((.*)\)$/is.exec(columnType.trim());
  if (!m) return null;
  const out: string[] = [];
  const re = /'((?:[^'\\]|''|\\.)*)'/g;
  let x: RegExpExecArray | null;
  while ((x = re.exec(m[1]!))) out.push(x[1]!.replace(/''/g, "'").replace(/\\(.)/g, '$1'));
  return out;
}

const NUMERIC_DEFAULT = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;

/**
 * information_schema.columns.column_default as a SQL expression that
 * recreates it. MySQL stores literals unquoted and marks expressions with
 * DEFAULT_GENERATED; MariaDB quotes literals itself.
 */
export function defaultSql(
  raw: string | null,
  extra: string,
  dataType: string,
  mariadb: boolean,
): string | null {
  if (raw === null) return null;
  if (mariadb) return raw === 'NULL' ? null : raw;
  if (/DEFAULT_GENERATED/i.test(extra)) {
    // CURRENT_TIMESTAMP[(n)] is allowed bare; any other expression needs parentheses.
    return /^current_timestamp(\(\d*\))?$/i.test(raw) ? raw : `(${raw})`;
  }
  const cat = typeCategory(dataType);
  if (dataType === 'bit') return /^b'/i.test(raw) ? raw : `b'${raw}'`;
  if (cat === 'N' && NUMERIC_DEFAULT.test(raw)) return raw;
  return quoteLiteral(raw);
}

interface ColumnRow {
  name: string;
  column_type: string;
  data_type: string;
  is_nullable: string;
  column_default: string | null;
  extra: string | null;
  charset: string | null;
  collation: string | null;
  comment: string | null;
  generation: string | null;
}

export async function getColumns(ctx: DbContext, schema: string, table: string): Promise<Column[]> {
  const [{ mariadb }, rows] = await Promise.all([
    serverFlavor(ctx),
    queryObjects<ColumnRow>(
      ctx.pool,
      `SELECT column_name AS name, column_type, data_type, is_nullable, column_default, extra,
              character_set_name AS charset, collation_name AS collation, column_comment AS comment,
              generation_expression AS generation
       FROM information_schema.columns
       WHERE table_schema = ? AND table_name = ?
       ORDER BY ordinal_position`,
      [schema, table],
    ),
  ]);
  return rows.map((c): Column => {
    const extra = c.extra ?? '';
    const dataType = c.data_type.toLowerCase();
    const generated = /GENERATED/i.test(extra) && !/DEFAULT_GENERATED/i.test(extra);
    return {
      name: c.name,
      type: c.column_type,
      typeName: dataType,
      category: typeCategory(dataType),
      enumValues: dataType === 'enum' || dataType === 'set' ? parseEnumValues(c.column_type) : null,
      nullable: c.is_nullable === 'YES',
      default: generated ? null : defaultSql(c.column_default, extra, dataType, mariadb),
      identity: /auto_increment/i.test(extra),
      generated,
      generation: generated ? c.generation || null : null,
      extra,
      charset: c.charset,
      collation: c.collation,
      comment: c.comment || null,
    };
  });
}

interface IndexRow {
  name: string;
  non_unique: string;
  seq: string;
  column_name: string | null;
  sub_part: string | null;
  collation: string | null;
  index_type: string;
  expression: string | null;
}

export async function getIndexes(ctx: DbContext, schema: string, table: string): Promise<Index[]> {
  const { mariadb, version } = await serverFlavor(ctx);
  // Functional key parts (EXPRESSION) exist from MySQL 8.0.13.
  const expr = !mariadb && version >= 80013 ? 'expression' : 'NULL';
  const rows = await queryObjects<IndexRow>(
    ctx.pool,
    `SELECT index_name AS name, non_unique, seq_in_index AS seq, column_name, sub_part, collation, index_type,
            ${expr} AS expression
     FROM information_schema.statistics
     WHERE table_schema = ? AND table_name = ?
     ORDER BY index_name = 'PRIMARY' DESC, index_name, seq_in_index`,
    [schema, table],
  );
  const byName = new Map<string, IndexRow[]>();
  for (const r of rows) (byName.get(r.name) ?? byName.set(r.name, []).get(r.name)!).push(r);

  return [...byName.entries()].map(([name, parts]) => {
    const first = parts[0]!;
    const primary = name === 'PRIMARY';
    const unique = first.non_unique === '0';
    const method = first.index_type.toUpperCase();
    const keyParts = parts.map((p) => {
      const col = p.column_name ? quoteIdent(p.column_name) : `(${p.expression ?? '?'})`;
      return `${col}${p.sub_part ? `(${p.sub_part})` : ''}${p.collation === 'D' ? ' DESC' : ''}`;
    });
    const kind = method === 'FULLTEXT' ? 'FULLTEXT ' : method === 'SPATIAL' ? 'SPATIAL ' : unique ? 'UNIQUE ' : '';
    const definition = primary
      ? `ALTER TABLE ${qualified(schema, table)} ADD PRIMARY KEY (${keyParts.join(', ')})`
      : `CREATE ${kind}INDEX ${quoteIdent(name)} ON ${qualified(schema, table)} (${keyParts.join(', ')})${method === 'HASH' ? ' USING HASH' : ''}`;
    return {
      name,
      definition,
      unique,
      primary,
      method,
      columns: parts.map((p) => p.column_name ?? `(${p.expression ?? '?'})`),
    };
  });
}

interface FkRow {
  name: string;
  schema: string;
  table: string;
  column: string;
  ref_schema: string;
  ref_table: string;
  ref_column: string;
  on_delete: string | null;
  on_update: string | null;
}

const FK_SELECT = `
  SELECT k.constraint_name AS name, k.table_schema AS \`schema\`, k.table_name AS \`table\`, k.column_name AS \`column\`,
         k.referenced_table_schema AS ref_schema, k.referenced_table_name AS ref_table, k.referenced_column_name AS ref_column,
         r.delete_rule AS on_delete, r.update_rule AS on_update
  FROM information_schema.key_column_usage k
  LEFT JOIN information_schema.referential_constraints r
    ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name AND r.table_name = k.table_name
  WHERE k.referenced_table_name IS NOT NULL`;

/** Group key_column_usage rows (one per column) into one entry per constraint. */
function groupFks(rows: FkRow[]): (FkRow & { columns: string[]; refColumns: string[] })[] {
  const map = new Map<string, FkRow & { columns: string[]; refColumns: string[] }>();
  for (const r of rows) {
    const key = `${r.schema}.${r.table}.${r.name}`;
    let fk = map.get(key);
    if (!fk) map.set(key, (fk = { ...r, columns: [], refColumns: [] }));
    fk.columns.push(r.column);
    fk.refColumns.push(r.ref_column);
  }
  return [...map.values()];
}

export async function getForeignKeys(ctx: DbContext, schema: string, table: string): Promise<ForeignKey[]> {
  const rows = await queryObjects<FkRow>(
    ctx.pool,
    `${FK_SELECT} AND k.table_schema = ? AND k.table_name = ? ORDER BY k.constraint_name, k.ordinal_position`,
    [schema, table],
  );
  return groupFks(rows).map((f) => ({
    name: f.name,
    columns: f.columns,
    refSchema: f.ref_schema,
    refTable: f.ref_table,
    refColumns: f.refColumns,
    onDelete: f.on_delete ?? 'NO ACTION',
    onUpdate: f.on_update ?? 'NO ACTION',
  }));
}

export async function getTableMeta(ctx: DbContext, schema: string, table: string): Promise<TableMeta> {
  const [rel] = await queryObjects<{
    type: string;
    rows: string | null;
    size: string | null;
    engine: string | null;
    collation: string | null;
    comment: string | null;
  }>(
    ctx.pool,
    `SELECT table_type AS type, table_rows AS \`rows\`, data_length + index_length AS size, engine,
            table_collation AS collation, table_comment AS comment
     FROM information_schema.tables WHERE table_schema = ? AND table_name = ?`,
    [schema, table],
  );
  if (!rel) throw new UserError(`Table ${schema}.${table} not found`, 404);
  const kind = relKind(rel.type);

  const { mariadb, version } = await serverFlavor(ctx);
  // CHECK constraints are enforced (and listed) from MySQL 8.0.16 / MariaDB 10.2.
  const hasChecks = mariadb || version >= 80016;

  const [columns, indexes, foreignKeys, incoming, tableCons, checks] = await Promise.all([
    getColumns(ctx, schema, table),
    kind === 'r' ? getIndexes(ctx, schema, table) : Promise.resolve([]),
    kind === 'r' ? getForeignKeys(ctx, schema, table) : Promise.resolve([]),
    queryObjects<FkRow>(
      ctx.pool,
      `${FK_SELECT} AND k.referenced_table_schema = ? AND k.referenced_table_name = ?
       ORDER BY k.table_schema, k.table_name, k.constraint_name, k.ordinal_position`,
      [schema, table],
    ),
    queryObjects<{ name: string; type: string }>(
      ctx.pool,
      `SELECT constraint_name AS name, constraint_type AS type FROM information_schema.table_constraints
       WHERE table_schema = ? AND table_name = ?`,
      [schema, table],
    ),
    hasChecks
      ? queryObjects<{ name: string; clause: string }>(
          ctx.pool,
          `SELECT c.constraint_name AS name, c.check_clause AS clause
           FROM information_schema.check_constraints c
           JOIN information_schema.table_constraints t
             ON t.constraint_schema = c.constraint_schema AND t.constraint_name = c.constraint_name
           WHERE t.table_schema = ? AND t.table_name = ? AND t.constraint_type = 'CHECK'`,
          [schema, table],
        ).catch(() => [])
      : Promise.resolve([]),
  ]);

  const referencedBy: IncomingReference[] = groupFks(incoming).map((f) => ({
    name: f.name,
    schema: f.schema,
    table: f.table,
    columns: f.columns,
    refColumns: f.refColumns,
  }));

  const cols = (names: string[]) => names.map(quoteIdent).join(', ');
  const constraints: Constraint[] = [];
  const order = { 'PRIMARY KEY': 0, UNIQUE: 1, 'FOREIGN KEY': 2, CHECK: 3 } as Record<string, number>;
  for (const c of [...tableCons].sort((a, b) => (order[a.type] ?? 9) - (order[b.type] ?? 9) || a.name.localeCompare(b.name))) {
    if (c.type === 'PRIMARY KEY' || c.type === 'UNIQUE') {
      const idx = indexes.find((i) => i.name === c.name);
      constraints.push({
        name: c.name,
        type: c.type === 'UNIQUE' ? 'u' : 'p',
        definition: `${c.type} (${cols(idx?.columns ?? [])})`,
      });
    } else if (c.type === 'FOREIGN KEY') {
      const fk = foreignKeys.find((f) => f.name === c.name);
      if (!fk) continue;
      let def = `FOREIGN KEY (${cols(fk.columns)}) REFERENCES ${fk.refSchema === schema ? '' : `${quoteIdent(fk.refSchema)}.`}${quoteIdent(fk.refTable)} (${cols(fk.refColumns)})`;
      if (fk.onDelete !== 'NO ACTION' && fk.onDelete !== 'RESTRICT') def += ` ON DELETE ${fk.onDelete}`;
      if (fk.onUpdate !== 'NO ACTION' && fk.onUpdate !== 'RESTRICT') def += ` ON UPDATE ${fk.onUpdate}`;
      constraints.push({ name: c.name, type: 'f', definition: def });
    } else if (c.type === 'CHECK') {
      const ch = checks.find((x) => x.name === c.name);
      constraints.push({ name: c.name, type: 'c', definition: `CHECK (${ch?.clause ?? '?'})` });
    }
  }

  const primaryKey = indexes.find((i) => i.primary)?.columns ?? [];
  // Without a primary key, a unique key over NOT NULL columns identifies rows just as well.
  const notNull = new Set(columns.filter((c) => !c.nullable).map((c) => c.name));
  const uniqueKey = primaryKey.length
    ? null
    : indexes.find(
        (i) =>
          i.unique &&
          i.method !== 'FULLTEXT' &&
          // every part a whole NOT NULL column: no expressions, no prefix lengths like `name`(10)
          i.columns.every((c) => notNull.has(c)) &&
          !/`\(\d+\)/.test(i.definition),
      );
  const keyMode = kind !== 'r' ? null : primaryKey.length ? 'pk' : uniqueKey ? 'unique' : null;
  const keyColumns = keyMode === 'pk' ? primaryKey : (uniqueKey?.columns ?? []);

  return {
    schema,
    table,
    kind,
    estimate: rel.rows === null ? -1 : Number(rel.rows),
    size: prettySize(Number(rel.size ?? 0)),
    engine: rel.engine,
    collation: rel.collation,
    comment: rel.comment || null,
    columns,
    primaryKey,
    keyMode,
    keyColumns,
    editable: !ctx.readonly && kind === 'r' && keyMode !== null,
    indexes,
    constraints,
    foreignKeys,
    referencedBy,
  };
}
