import type { GraphColumn, GraphForeignKey, GraphTable, SchemaGraph } from '../shared/types.js';
import { queryObjects, type DbContext } from './client.js';
import { relKind } from './introspect.js';

/** Every table in this database with its columns, plus every foreign key, for the ER diagram. */
export async function getSchemaGraph(ctx: DbContext): Promise<SchemaGraph> {
  const [tables, columns, pks, fks] = await Promise.all([
    queryObjects<{ name: string; type: string; rows: string | null; comment: string | null }>(
      ctx.pool,
      `SELECT table_name AS name, table_type AS type, table_rows AS \`rows\`, table_comment AS comment
       FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [ctx.database],
    ),
    queryObjects<{ table: string; name: string; type: string; nullable: string }>(
      ctx.pool,
      `SELECT table_name AS \`table\`, column_name AS name, column_type AS type, is_nullable AS nullable
       FROM information_schema.columns WHERE table_schema = ? ORDER BY table_name, ordinal_position`,
      [ctx.database],
    ),
    queryObjects<{ table: string; name: string; seq: string }>(
      ctx.pool,
      `SELECT table_name AS \`table\`, column_name AS name, seq_in_index AS seq
       FROM information_schema.statistics WHERE table_schema = ? AND index_name = 'PRIMARY'`,
      [ctx.database],
    ),
    queryObjects<{
      name: string;
      table: string;
      column: string;
      ref_schema: string;
      ref_table: string;
      ref_column: string;
      on_delete: string | null;
    }>(
      ctx.pool,
      `SELECT k.constraint_name AS name, k.table_name AS \`table\`, k.column_name AS \`column\`,
              k.referenced_table_schema AS ref_schema, k.referenced_table_name AS ref_table, k.referenced_column_name AS ref_column,
              r.delete_rule AS on_delete
       FROM information_schema.key_column_usage k
       LEFT JOIN information_schema.referential_constraints r
         ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name AND r.table_name = k.table_name
       WHERE k.table_schema = ? AND k.referenced_table_name IS NOT NULL
       ORDER BY k.table_name, k.constraint_name, k.ordinal_position`,
      [ctx.database],
    ),
  ]);

  const pkPos = new Map(pks.map((p) => [`${p.table}\0${p.name}`, Number(p.seq)]));
  const colsByTable = new Map<string, GraphColumn[]>();
  for (const c of columns) {
    const list = colsByTable.get(c.table) ?? colsByTable.set(c.table, []).get(c.table)!;
    list.push({ name: c.name, type: c.type, nullable: c.nullable === 'YES', pk: pkPos.get(`${c.table}\0${c.name}`) ?? 0 });
  }

  const graphTables: GraphTable[] = tables.map((t) => ({
    schema: ctx.database,
    name: t.name,
    kind: relKind(t.type),
    columns: colsByTable.get(t.name) ?? [],
    rows: t.rows === null ? -1 : Number(t.rows),
    comment: t.comment || null,
  }));

  const byKey = new Map<string, GraphForeignKey>();
  for (const f of fks) {
    const key = `${f.table}\0${f.name}`;
    let fk = byKey.get(key);
    if (!fk) {
      fk = {
        name: f.name,
        schema: ctx.database,
        table: f.table,
        columns: [],
        refSchema: f.ref_schema,
        refTable: f.ref_table,
        refColumns: [],
        onDelete: f.on_delete ?? 'NO ACTION',
      };
      byKey.set(key, fk);
    }
    fk.columns.push(f.column);
    fk.refColumns.push(f.ref_column);
  }

  return { tables: graphTables, foreignKeys: [...byKey.values()] };
}
