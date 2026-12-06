import { exec, queryObjects, type DbContext } from './client.js';
import { UserError } from './errors.js';
import { getColumns } from './introspect.js';
import { READONLY_MESSAGE } from './rows.js';
import { createTableSql, validateTable, type NewTable } from '../shared/create-table.js';
import { alterSql, validateAlter, type AlterAction } from '../shared/alter.js';

export async function createTable(ctx: DbContext, spec: NewTable): Promise<{ ok: true; message: string }> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  const errors = validateTable(spec);
  if (errors.length) throw new UserError(errors.join(' '));
  // DDL commits implicitly in MySQL; a single CREATE TABLE is atomic on its own.
  await exec(ctx.pool, createTableSql(spec));
  return { ok: true, message: `Created ${spec.name}` };
}

export interface Catalog {
  /** Databases you can create tables in (the current one first). */
  schemas: string[];
  /** MySQL has no user-defined types; kept for the shared UI. */
  types: { name: string; kind: string }[];
  engines: string[];
  collations: string[];
  defaultCollation: string;
}

export async function getCatalog(ctx: DbContext): Promise<Catalog> {
  const [engines, collations, dflt] = await Promise.all([
    queryObjects<{ name: string }>(
      ctx.pool,
      `SELECT engine AS name FROM information_schema.engines WHERE support IN ('YES', 'DEFAULT') ORDER BY support = 'DEFAULT' DESC, engine`,
    ),
    queryObjects<{ name: string }>(
      ctx.pool,
      `SELECT collation_name AS name FROM information_schema.collations
       WHERE character_set_name IN ('utf8mb4', 'utf8mb3', 'latin1', 'ascii', 'binary') ORDER BY character_set_name = 'utf8mb4' DESC, collation_name`,
    ),
    queryObjects<{ c: string }>(ctx.pool, 'SELECT @@collation_database AS c'),
  ]);
  return {
    schemas: [ctx.database],
    types: [],
    engines: engines.map((e) => e.name),
    collations: collations.map((c) => c.name),
    defaultCollation: dflt[0]?.c ?? '',
  };
}

/** Apply one Structure-tab change (columns, indexes, constraints). */
export async function alterTable(
  ctx: DbContext,
  schema: string,
  table: string,
  a: AlterAction,
): Promise<{ ok: true; message: string }> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  const errors = validateAlter(a);
  if (errors.length) throw new UserError(errors.join(' '));
  const columns = await getColumns(ctx, schema, table);
  if (a.action === 'alterColumn' && !columns.some((c) => c.name === a.column))
    throw new UserError(`Unknown column "${a.column}"`, 404);
  const statements = alterSql(schema, table, a, columns);
  // Each ALTER TABLE is atomic in MySQL 8 (and DDL can't be rolled back anyway).
  for (const s of statements) await exec(ctx.pool, s);
  return { ok: true, message: ALTER_DONE[a.action] };
}

const ALTER_DONE: Record<AlterAction['action'], string> = {
  addColumn: 'Column added',
  alterColumn: 'Column updated',
  dropColumn: 'Column dropped',
  createIndex: 'Index created',
  dropIndex: 'Index dropped',
  dropConstraint: 'Constraint dropped',
};
