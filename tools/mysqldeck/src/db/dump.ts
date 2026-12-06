import type { Readable } from 'node:stream';
import type { FieldPacket } from 'mysql2';
import type mysql from 'mysql2/promise';
import { sqlLiteral } from '../shared/export.js';
import { binaryColumns, coreConnection, queryObjects, queryRaw, toCells, type DbContext } from './client.js';
import { UserError } from './errors.js';
import { getColumns, serverFlavor } from './introspect.js';
import { qualified, quoteIdent } from './sql.js';

/**
 * A mysqldump-style SQL export, generated over the normal connection so it
 * works without mysqldump installed. Restores with `mysql <db> < dump.sql`
 * (or the Import page).
 *
 * Order: tables (SHOW CREATE TABLE, foreign keys included: checks are off
 * while loading), data as multi-row INSERTs, views, routines, triggers,
 * events. Not included: accounts and grants.
 */

export interface TableId {
  schema: string;
  table: string;
}

export interface DumpOptions {
  /** Tables to include; empty means the whole database (plus views, routines and events). */
  tables: TableId[];
  structure: boolean;
  data: boolean;
}

/** Rows per INSERT and a rough cap on statement size, like mysqldump's extended inserts. */
const ROWS_PER_INSERT = 1000;
const BYTES_PER_INSERT = 512 * 1024;

async function resolveTables(ctx: DbContext, wanted: TableId[]): Promise<string[]> {
  const rows = await queryObjects<{ name: string }>(
    ctx.pool,
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name`,
    [ctx.database],
  );
  const all = rows.map((r) => r.name);
  if (!wanted.length) return all;
  const missing = wanted.filter((w) => w.schema !== ctx.database || !all.includes(w.table));
  if (missing.length) throw new UserError(`Unknown table: ${missing.map((m) => `${m.schema}.${m.table}`).join(', ')}`);
  const keys = new Set(wanted.map((w) => w.table));
  return all.filter((t) => keys.has(t));
}

/** Views in an order where each comes after the views it selects from. */
async function orderedViews(ctx: DbContext): Promise<string[]> {
  const views = (
    await queryObjects<{ name: string }>(
      ctx.pool,
      `SELECT table_name AS name FROM information_schema.views WHERE table_schema = ? ORDER BY table_name`,
      [ctx.database],
    )
  ).map((v) => v.name);
  const deps = await queryObjects<{ view: string; uses: string }>(
    ctx.pool,
    `SELECT view_name AS \`view\`, table_name AS uses FROM information_schema.view_table_usage
     WHERE view_schema = ? AND table_schema = ?`,
    [ctx.database, ctx.database],
  ).catch(() => []);
  const set = new Set(views);
  const out: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (v: string) => {
    if (state.has(v)) return;
    state.set(v, 'visiting');
    for (const d of deps) if (d.view === v && set.has(d.uses)) visit(d.uses);
    state.set(v, 'done');
    out.push(v);
  };
  for (const v of views) visit(v);
  return out;
}

const block = (sql: string) => `DELIMITER ;;\n${sql.trimEnd()};;\nDELIMITER ;\n\n`;

async function* tableData(
  conn: mysql.PoolConnection,
  schema: string,
  table: string,
  columns: { name: string; typeName: string }[],
): AsyncGenerator<string> {
  const list = columns.map((c) => quoteIdent(c.name)).join(', ');
  const head = `INSERT INTO ${quoteIdent(table)} (${list}) VALUES\n`;
  const query = coreConnection(conn).query({ sql: `SELECT ${list} FROM ${qualified(schema, table)}`, rowsAsArray: true });
  let binary: boolean[] = [];
  query.on('fields', (f: FieldPacket[]) => (binary = binaryColumns(f)));
  const stream = query.stream({ highWaterMark: ROWS_PER_INSERT }) as Readable;

  let tuples: string[] = [];
  let size = 0;
  const flush = () => {
    const sql = `${head}${tuples.join(',\n')};\n`;
    tuples = [];
    size = 0;
    return sql;
  };
  for await (const r of stream) {
    const cells = toCells(r as unknown[], binary);
    const t = `(${cells.map((v, i) => sqlLiteral(v, columns[i]!.typeName)).join(',')})`;
    tuples.push(t);
    size += t.length;
    if (tuples.length >= ROWS_PER_INSERT || size >= BYTES_PER_INSERT) yield flush();
  }
  if (tuples.length) yield flush();
}

/**
 * Generate the dump on one connection inside a consistent-snapshot,
 * read-only transaction, so every table is read at the same moment.
 */
export async function* dumpSql(ctx: DbContext, opts: DumpOptions): AsyncGenerator<string> {
  if (!opts.structure && !opts.data) throw new UserError('Choose structure, data, or both');
  const full = opts.tables.length === 0;
  const tables = await resolveTables(ctx, opts.tables);
  const { mariadb } = await serverFlavor(ctx);

  const conn = await ctx.pool.getConnection();
  let clean = false;
  try {
    // TIMESTAMP values come out in UTC and the dump says so, so they restore to the same instants.
    await conn.query(`SET SESSION time_zone = '+00:00'`);
    await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');

    const [info] = await queryObjects<{ version: string; now: string }>(conn, 'SELECT VERSION() AS version, NOW() AS now');
    yield (
      `-- mysqldeck dump of database \`${ctx.database}\` (${mariadb ? 'MariaDB' : 'MySQL'} ${info!.version})\n` +
      `-- Created ${info!.now} UTC\n` +
      `-- ${full ? 'Whole database' : `${tables.length} table(s)`}; ${opts.structure && opts.data ? 'structure and data' : opts.structure ? 'structure only' : 'data only'}\n` +
      `-- Restore with: mysql <database> < <this file>\n\n` +
      `/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;\n` +
      `SET NAMES utf8mb4;\n` +
      `/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;\n` +
      `/*!40103 SET TIME_ZONE='+00:00' */;\n` +
      `/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;\n` +
      `/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;\n` +
      `/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;\n\n`
    );

    if (opts.structure) {
      yield `-- Tables\n\n`;
      for (const t of tables) {
        const r = await queryRaw(conn, `SHOW CREATE TABLE ${qualified(ctx.database, t)}`);
        yield `${r.rows[0]![1]};\n\n`;
      }
    }

    if (opts.data) {
      yield `-- Data\n\n`;
      for (const t of tables) {
        const columns = (await getColumns(ctx, ctx.database, t))
          .filter((c) => !c.generated)
          .map((c) => ({ name: c.name, typeName: c.typeName }));
        let any = false;
        for await (const sql of tableData(conn, ctx.database, t, columns)) {
          if (!any) yield `LOCK TABLES ${quoteIdent(t)} WRITE;\n`;
          any = true;
          yield sql;
        }
        if (any) yield `UNLOCK TABLES;\n\n`;
      }
    }

    if (opts.structure) {
      if (full) {
        const views = await orderedViews(ctx);
        if (views.length) {
          yield `-- Views\n\n`;
          for (const v of views) {
            const r = await queryRaw(conn, `SHOW CREATE VIEW ${qualified(ctx.database, v)}`);
            yield `${r.rows[0]![1]};\n\n`;
          }
        }

        const routines = await queryObjects<{ name: string; type: string }>(
          conn,
          `SELECT routine_name AS name, routine_type AS type FROM information_schema.routines
           WHERE routine_schema = ? ORDER BY routine_type, routine_name`,
          [ctx.database],
        );
        if (routines.length) {
          yield `-- Routines\n\n`;
          for (const r of routines) {
            const res = await queryRaw(conn, `SHOW CREATE ${r.type} ${qualified(ctx.database, r.name)}`);
            const def = res.rows[0]?.[2];
            yield def ? block(def) : `-- ${r.type} ${r.name}: definition not visible to this account\n\n`;
          }
        }
      }

      const triggers = await queryObjects<{ name: string; table: string }>(
        conn,
        `SELECT trigger_name AS name, event_object_table AS \`table\` FROM information_schema.triggers
         WHERE trigger_schema = ? ORDER BY event_object_table, action_timing, event_manipulation, action_order`,
        [ctx.database],
      );
      const included = new Set(tables);
      const wantedTriggers = triggers.filter((t) => included.has(t.table));
      if (wantedTriggers.length) {
        yield `-- Triggers\n\n`;
        for (const t of wantedTriggers) {
          const res = await queryRaw(conn, `SHOW CREATE TRIGGER ${qualified(ctx.database, t.name)}`);
          yield block(res.rows[0]![2]!);
        }
      }

      if (full) {
        const events = await queryObjects<{ name: string }>(
          conn,
          `SELECT event_name AS name FROM information_schema.events WHERE event_schema = ? ORDER BY event_name`,
          [ctx.database],
        );
        if (events.length) {
          yield `-- Events\n\n`;
          for (const e of events) {
            const res = await queryRaw(conn, `SHOW CREATE EVENT ${qualified(ctx.database, e.name)}`);
            yield block(res.rows[0]![3]!);
          }
        }
      }
    }

    yield (
      `/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;\n` +
      `/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;\n` +
      `/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;\n` +
      `/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;\n` +
      `/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;\n\n` +
      `-- End of mysqldeck dump\n`
    );
    clean = true;
  } finally {
    if (clean) {
      await conn.query('ROLLBACK').catch(() => {});
      await conn.query('SET SESSION time_zone = DEFAULT').catch(() => {});
      conn.release();
    } else {
      // Stopped mid-stream (error or client gone): the connection may be mid-result.
      conn.destroy();
    }
  }
}
