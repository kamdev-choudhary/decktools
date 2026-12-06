import type mysql from 'mysql2/promise';
import type { TableAction } from '../shared/types.js';
import { exec, queryObjects, queryRaw, type DbContext } from './client.js';
import { UserError } from './errors.js';
import { getTableMeta } from './introspect.js';
import { READONLY_MESSAGE } from './rows.js';
import { qualified, quoteIdent } from './sql.js';

export type { TableAction };

export type MaintenanceAction = 'analyze' | 'optimize' | 'check';

interface AdminRow {
  Table: string;
  Op: string;
  Msg_type: string;
  Msg_text: string;
}

/**
 * ANALYZE / OPTIMIZE / CHECK TABLE report problems as result rows, not
 * errors. Throw on an error row, return the notes otherwise.
 */
async function adminStatement(pool: mysql.Pool, verb: string, rel: string): Promise<string[]> {
  const rows = await queryObjects<AdminRow>(pool, `${verb} TABLE ${rel}`);
  const errors = rows.filter((r) => /^error$/i.test(r.Msg_type)).map((r) => r.Msg_text);
  if (errors.length) throw new UserError(errors.join(' '));
  const bad = rows.find((r) => /^status$/i.test(r.Msg_type) && !/^(ok|table is already up to date)$/i.test(r.Msg_text));
  if (bad) throw new UserError(`${verb} TABLE: ${bad.Msg_text}`);
  return rows.filter((r) => /^(note|warning|info)$/i.test(r.Msg_type)).map((r) => r.Msg_text);
}

/** Run statements on one connection with FOREIGN_KEY_CHECKS off, then restore them. */
async function withoutForeignKeyChecks(pool: mysql.Pool, statements: string[]): Promise<void> {
  const conn = await pool.getConnection();
  try {
    await conn.query('SET SESSION FOREIGN_KEY_CHECKS = 0');
    for (const s of statements) await conn.query(s);
  } finally {
    await conn.query('SET SESSION FOREIGN_KEY_CHECKS = 1').catch(() => conn.destroy());
    conn.release();
  }
}

export async function runTableAction(
  ctx: DbContext,
  schema: string,
  table: string,
  a: TableAction,
): Promise<{ ok: true; message: string }> {
  const meta = await getTableMeta(ctx, schema, table);
  const rel = qualified(schema, table);
  const isTable = meta.kind === 'r';
  // ANALYZE writes statistics, so only CHECK TABLE works on a read-only session.
  const changes = a.action !== 'check';
  if (ctx.readonly && changes) throw new UserError(READONLY_MESSAGE, 403);

  switch (a.action) {
    case 'truncate': {
      if (!isTable) throw new UserError('Only tables can be emptied');
      const sql = `TRUNCATE TABLE ${rel}`;
      if (a.ignoreForeignKeys) await withoutForeignKeyChecks(ctx.pool, [sql]);
      else await exec(ctx.pool, sql);
      return { ok: true, message: `Emptied ${table}` };
    }

    case 'drop': {
      const sql = `DROP ${isTable ? 'TABLE' : 'VIEW'} ${rel}`;
      if (a.ignoreForeignKeys) await withoutForeignKeyChecks(ctx.pool, [sql]);
      else await exec(ctx.pool, sql);
      return { ok: true, message: `Dropped ${table}` };
    }

    case 'rename':
      await exec(ctx.pool, `RENAME TABLE ${rel} TO ${qualified(schema, a.newName)}`);
      return { ok: true, message: `Renamed to ${a.newName}` };

    case 'duplicate': {
      if (!isTable) throw new UserError('Only tables can be duplicated');
      const target = qualified(schema, a.newName);
      // Columns, defaults, indexes, AUTO_INCREMENT and comments; not foreign keys or triggers.
      await exec(ctx.pool, `CREATE TABLE ${target} LIKE ${rel}`);
      if (a.withData) {
        const cols = meta.columns
          .filter((c) => !c.generated)
          .map((c) => quoteIdent(c.name))
          .join(', ');
        try {
          await exec(ctx.pool, `INSERT INTO ${target} (${cols}) SELECT ${cols} FROM ${rel}`);
        } catch (e) {
          // DDL can't be rolled back: don't leave a half-made copy behind.
          await exec(ctx.pool, `DROP TABLE ${target}`).catch(() => {});
          throw e;
        }
      }
      return { ok: true, message: `Created ${a.newName}${a.withData ? ' with data' : ''}` };
    }

    case 'optimize': {
      if (!isTable) throw new UserError('Only tables can be optimized');
      await adminStatement(ctx.pool, 'OPTIMIZE', rel);
      return { ok: true, message: `Optimized ${table}` };
    }

    case 'analyze':
      if (!isTable) throw new UserError('Only tables can be analyzed');
      await adminStatement(ctx.pool, 'ANALYZE', rel);
      return { ok: true, message: `Analyzed ${table}` };

    case 'check': {
      if (!isTable) throw new UserError('Only tables can be checked');
      const notes = await adminStatement(ctx.pool, 'CHECK', rel);
      return { ok: true, message: notes.length ? `${table}: ${notes.join(' ')}` : `${table} is OK` };
    }

    case 'resetAutoIncrement':
      if (!isTable) throw new UserError('Only tables have an auto-increment counter');
      await exec(ctx.pool, `ALTER TABLE ${rel} AUTO_INCREMENT = ${Math.max(1, Math.trunc(a.value))}`);
      return { ok: true, message: `The next auto-increment value is at least ${Math.max(1, Math.trunc(a.value))}` };
  }
}

/** SHOW CREATE output for a table (with its triggers) or a view. */
export async function relationDdl(ctx: DbContext, schema: string, table: string): Promise<string> {
  const meta = await getTableMeta(ctx, schema, table);
  const rel = qualified(schema, table);
  if (meta.kind === 'v') {
    const r = await queryRaw(ctx.pool, `SHOW CREATE VIEW ${rel}`);
    return `${r.rows[0]![1]};\n`;
  }
  const r = await queryRaw(ctx.pool, `SHOW CREATE TABLE ${rel}`);
  let out = `${r.rows[0]![1]};\n`;
  const triggers = await queryObjects<{ name: string }>(
    ctx.pool,
    `SELECT trigger_name AS name FROM information_schema.triggers
     WHERE event_object_schema = ? AND event_object_table = ? ORDER BY action_timing, event_manipulation, action_order`,
    [schema, table],
  );
  for (const t of triggers) {
    const tr = await queryRaw(ctx.pool, `SHOW CREATE TRIGGER ${qualified(schema, t.name)}`);
    out += `\nDELIMITER ;;\n${tr.rows[0]![2]};;\nDELIMITER ;\n`;
  }
  return out;
}

/** ANALYZE, OPTIMIZE or CHECK a batch of tables, one at a time. */
export async function runMaintenance(
  ctx: DbContext,
  action: MaintenanceAction,
  tables: { schema: string; table: string }[],
): Promise<{ ok: true; message: string; done: number; failed: { table: string; error: string }[] }> {
  if (ctx.readonly && action !== 'check') throw new UserError(READONLY_MESSAGE, 403);
  const failed: { table: string; error: string }[] = [];
  let done = 0;
  for (const t of tables) {
    try {
      await adminStatement(ctx.pool, action.toUpperCase(), qualified(t.schema, t.table));
      done++;
    } catch (e) {
      failed.push({ table: t.table, error: (e as Error).message });
    }
  }
  const verb = action === 'optimize' ? 'Optimized' : action === 'check' ? 'Checked' : 'Analyzed';
  return {
    ok: true,
    message: `${verb} ${done} table${done === 1 ? '' : 's'}${failed.length ? `, ${failed.length} failed` : ''}`,
    done,
    failed,
  };
}
