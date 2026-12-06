import type {
  Cell,
  Filter,
  FilterMatch,
  MutationResponse,
  RowKey,
  RowsRequest,
  RowsResponse,
  TableMeta,
} from '../shared/types.js';
import { exec, queryRaw, withTransaction, type DbContext } from './client.js';
import { UserError } from './errors.js';
import { getTableMeta } from './introspect.js';
import { FILTER_SQL, isListOp, isUnaryOp, qualified, quoteIdent, splitList } from './sql.js';
import { valueSql } from './values.js';

/** Above this row estimate an unfiltered COUNT(*) is skipped as too slow. */
const EXACT_COUNT_THRESHOLD = 50_000;

export const READONLY_MESSAGE = 'mysqldeck is running in --readonly mode';

function assertColumns(meta: TableMeta, names: Iterable<string>): void {
  const known = new Set(meta.columns.map((c) => c.name));
  for (const name of names) {
    if (!known.has(name)) throw new UserError(`Unknown column "${name}" on ${meta.schema}.${meta.table}`);
  }
}

function assertWritable(ctx: DbContext, meta: TableMeta): void {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  if (!meta.editable)
    throw new UserError(
      `${meta.schema}.${meta.table} has no primary key (or unique NOT NULL key) or is a view, so it cannot be edited here`,
    );
}

function buildWhere(meta: TableMeta, filters: Filter[], match: FilterMatch, values: unknown[]): string {
  assertColumns(
    meta,
    filters.map((f) => f.col),
  );
  const parts = filters.map((f) => {
    const toSql = FILTER_SQL[f.op];
    const col = quoteIdent(f.col);
    if (isUnaryOp(f.op)) return toSql(col, '');
    if (isListOp(f.op)) {
      const list = splitList(f.val ?? '');
      // IN () is a syntax error: an empty list matches nothing (or, negated, everything).
      if (!list.length) return f.op === 'in' ? 'FALSE' : 'TRUE';
      values.push(list); // mysql2 expands an array into 'a', 'b', …
      return toSql(col, '?');
    }
    values.push(f.val ?? '');
    return toSql(col, '?');
  });
  if (!parts.length) return '';
  // Parenthesise each condition so OR can't bind across an operator's own logic.
  return ` WHERE ${parts.map((p) => `(${p})`).join(match === 'or' ? ' OR ' : ' AND ')}`;
}

function buildKeyWhere(meta: TableMeta, key: RowKey, values: unknown[]): string {
  if (!meta.keyMode) throw new UserError('This table has no key; rows cannot be addressed');
  const byName = new Map(meta.columns.map((c) => [c.name, c]));
  return meta.keyColumns
    .map((col) => {
      if (!(col in key)) throw new UserError(`Missing key column "${col}"`);
      const v = valueSql(byName.get(col), key[col] ?? null);
      values.push(v.param);
      return `${quoteIdent(col)} <=> ${v.sql}`;
    })
    .join(' AND ');
}

/** WHERE (with its parameters) and ORDER BY for a filtered/sorted read of a table. */
export function buildQueryParts(
  meta: TableMeta,
  req: Pick<RowsRequest, 'filters' | 'match' | 'sort' | 'dir'>,
): { where: string; values: unknown[]; orderBy: string } {
  const values: unknown[] = [];
  const where = buildWhere(meta, req.filters ?? [], req.match ?? 'and', values);

  let orderBy = '';
  if (req.sort) {
    assertColumns(meta, [req.sort]);
    const col = quoteIdent(req.sort);
    // NULLs last either way, like the Postgres deck (MySQL sorts them first ascending).
    orderBy = ` ORDER BY ${col} IS NULL, ${col} ${req.dir === 'desc' ? 'DESC' : 'ASC'}`;
  } else if (meta.keyColumns.length) {
    orderBy = ` ORDER BY ${meta.keyColumns.map(quoteIdent).join(', ')}`;
  }
  return { where, values, orderBy };
}

export async function selectRows(ctx: DbContext, req: RowsRequest): Promise<RowsResponse> {
  const meta = await getTableMeta(ctx, req.schema, req.table);
  const limit = Math.min(Math.max(req.limit, 1), ctx.maxRows);
  const offset = Math.max(req.offset, 0);
  const rel = qualified(req.schema, req.table);

  const { where, values, orderBy } = buildQueryParts(meta, req);
  const select = `SELECT * FROM ${rel}${where}${orderBy} LIMIT ${limit} OFFSET ${offset}`;

  const countPromise: Promise<{ total: number; totalExact: boolean }> =
    !where && meta.kind === 'r' && meta.estimate > EXACT_COUNT_THRESHOLD
      ? Promise.resolve({ total: meta.estimate, totalExact: false })
      : queryRaw(ctx.pool, `SELECT COUNT(*) FROM ${rel}${where}`, values).then((r) => ({
          total: Number(r.rows[0]![0]),
          totalExact: true,
        }));

  const [result, count] = await Promise.all([queryRaw(ctx.pool, select, values), countPromise]);
  return { fields: result.fields, rows: result.rows, ...count, limit, offset };
}

export async function insertRow(
  ctx: DbContext,
  schema: string,
  table: string,
  row: Record<string, Cell>,
): Promise<MutationResponse> {
  const meta = await getTableMeta(ctx, schema, table);
  assertWritable(ctx, meta);
  const names = Object.keys(row);
  assertColumns(meta, names);
  const byName = new Map(meta.columns.map((c) => [c.name, c]));
  const parts = names.map((n) => valueSql(byName.get(n), row[n] ?? null));
  const rel = qualified(schema, table);
  const sql = names.length
    ? `INSERT INTO ${rel} (${names.map(quoteIdent).join(', ')}) VALUES (${parts.map((p) => p.sql).join(', ')})`
    : `INSERT INTO ${rel} () VALUES ()`;
  const result = await exec(
    ctx.pool,
    sql,
    parts.map((p) => p.param),
  );
  return { rowCount: result.affectedRows };
}

export async function updateRow(
  ctx: DbContext,
  schema: string,
  table: string,
  key: RowKey,
  changes: Record<string, Cell>,
): Promise<MutationResponse> {
  const meta = await getTableMeta(ctx, schema, table);
  assertWritable(ctx, meta);
  const names = Object.keys(changes);
  if (!names.length) return { rowCount: 0 };
  assertColumns(meta, names);
  const byName = new Map(meta.columns.map((c) => [c.name, c]));

  const values: unknown[] = [];
  const set = names
    .map((n) => {
      const v = valueSql(byName.get(n), changes[n] ?? null);
      values.push(v.param);
      return `${quoteIdent(n)} = ${v.sql}`;
    })
    .join(', ');
  const where = buildKeyWhere(meta, key, values);

  return withTransaction(ctx.pool, async (conn) => {
    // affectedRows counts matched rows (mysql2 sets CLIENT_FOUND_ROWS), changed or not.
    const result = await exec(conn, `UPDATE ${qualified(schema, table)} SET ${set} WHERE ${where}`, values);
    if (result.affectedRows !== 1) {
      throw new UserError(`Expected to update 1 row but matched ${result.affectedRows}. Nothing was changed.`, 409);
    }
    return { rowCount: 1 };
  });
}

export async function deleteRows(
  ctx: DbContext,
  schema: string,
  table: string,
  keys: RowKey[],
): Promise<MutationResponse> {
  const meta = await getTableMeta(ctx, schema, table);
  assertWritable(ctx, meta);
  const rel = qualified(schema, table);

  return withTransaction(ctx.pool, async (conn) => {
    let rowCount = 0;
    for (const key of keys) {
      const values: unknown[] = [];
      const where = buildKeyWhere(meta, key, values);
      const result = await exec(conn, `DELETE FROM ${rel} WHERE ${where} LIMIT 2`, values);
      if (result.affectedRows > 1) {
        throw new UserError(`A key matched ${result.affectedRows} rows. Nothing was deleted.`, 409);
      }
      rowCount += result.affectedRows;
    }
    return { rowCount };
  });
}
