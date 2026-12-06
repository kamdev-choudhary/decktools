import type { FieldPacket, ResultSetHeader } from 'mysql2/promise';
import type { QueryResponse, QueryResult } from '../shared/types.js';
import { binaryColumns, toCells, type DbContext } from './client.js';
import { UserError } from './errors.js';
import { quoteIdent, readonlyRefusal, splitStatements, statementKeyword } from './sql.js';

type Raw = unknown[][] | ResultSetHeader;

const isHeader = (r: unknown): r is ResultSetHeader =>
  !!r && typeof r === 'object' && !Array.isArray(r) && 'affectedRows' in r;

/**
 * MySQL reports syntax errors as "… near 'rest of query' at line N". Turn
 * that into a 1-based offset into the submitted SQL so the editor can point at it.
 */
export function errorPosition(sql: string, message: string): number | undefined {
  const m = /near '([\s\S]*)' at line (\d+)$/.exec(message);
  if (!m) return undefined;
  const near = m[1]!;
  if (!near) return sql.trimEnd().length; // error at the very end
  const i = sql.indexOf(near.slice(0, 80));
  return i >= 0 ? i + 1 : undefined;
}

/**
 * Run arbitrary SQL from the editor. Several statements (and CALLs returning
 * several result sets) give one result each. Runs on the multi-statement
 * pool, on a connection reset to this database first so a USE in an earlier
 * script can't leak into this one.
 */
export async function runQuery(ctx: DbContext, sql: string): Promise<QueryResponse> {
  if (ctx.readonly) {
    const refusal = readonlyRefusal(sql);
    if (refusal) throw new UserError(refusal, 403);
  }
  const statements = splitStatements(sql);
  const conn = await ctx.scriptPool().getConnection();
  try {
    await conn.query(`USE ${quoteIdent(ctx.database)}`);
    const started = performance.now();
    let rows: unknown;
    let fields: unknown;
    try {
      [rows, fields] = await conn.query({ sql, rowsAsArray: true });
    } catch (e) {
      const err = e as Error & { sqlMessage?: string; position?: number };
      if (err.sqlMessage) err.position = errorPosition(sql, err.sqlMessage);
      throw err;
    }
    const ms = performance.now() - started;

    // One statement gives (rows, fields); several give arrays of each, with
    // `undefined` fields for statements that return no rows.
    const multi = Array.isArray(fields) && fields.some((f) => f === undefined || Array.isArray(f));
    const raws: Raw[] = multi ? (rows as Raw[]) : [rows as Raw];
    const fieldSets: (FieldPacket[] | undefined)[] = multi
      ? (fields as (FieldPacket[] | undefined)[])
      : [fields as FieldPacket[] | undefined];

    const results: QueryResult[] = [];
    let stmt = 0;
    raws.forEach((r, i) => {
      const f = fieldSets[i];
      const keyword = statementKeyword(statements[Math.min(stmt, statements.length - 1)] ?? '') || 'SQL';
      if (isHeader(r)) {
        // A CALL ends with an OK packet after its result sets; don't show it as a separate result.
        if (keyword === 'CALL' && i > 0 && !isHeader(raws[i - 1])) {
          stmt++;
          return;
        }
        results.push({ command: keyword, rowCount: r.affectedRows, fields: [], rows: [], truncated: false });
        stmt++;
      } else {
        const binary = binaryColumns(f);
        const all = r as unknown[][];
        results.push({
          command: keyword,
          rowCount: all.length,
          fields: (f ?? []).map((x) => x.name),
          rows: all.slice(0, ctx.maxRows).map((row) => toCells(row, binary)),
          truncated: all.length > ctx.maxRows,
        });
        if (keyword !== 'CALL') stmt++;
      }
    });

    // Warnings belong to the last statement only (that's all SHOW WARNINGS keeps).
    const last = raws.at(-1);
    if (results.length && isHeader(last) && last.warningStatus > 0) {
      const [w] = await conn.query({ sql: 'SHOW WARNINGS', rowsAsArray: true });
      results.at(-1)!.warnings = (w as unknown[][]).map((x) => `${String(x[0])} ${String(x[1])}: ${String(x[2])}`);
    }
    return { ms, results };
  } finally {
    conn.release();
  }
}
