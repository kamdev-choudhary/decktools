import type { ExplainResponse, PlanNode, StatementSort, StatementsResponse } from '../shared/types.js';
import { exec, queryObjects, queryRaw, type DbContext } from './client.js';
import { UserError } from './errors.js';
import { serverFlavor } from './introspect.js';
import { READONLY_MESSAGE } from './rows.js';
import { splitStatements, stripLeadingComments } from './sql.js';

const NUM = '([\\d.]+(?:e[-+]?\\d+)?)';
const COST = new RegExp(`\\s*\\(cost=${NUM}(?:\\.\\.${NUM})? rows=${NUM}\\)`, 'i');
const ACTUAL = new RegExp(`\\s*\\(actual time=${NUM}\\.\\.${NUM} rows=${NUM} loops=(\\d+)\\)`, 'i');
const NEVER = /\s*\(never executed\)/i;

/**
 * Parse EXPLAIN FORMAT=TREE / EXPLAIN ANALYZE output: one iterator per line,
 * "-> " after four spaces of indent per level, figures in trailing brackets.
 */
export function parseTreePlan(text: string): PlanNode {
  const root: PlanNode = { operation: 'Query', children: [] };
  const stack: { depth: number; node: PlanNode }[] = [{ depth: -1, node: root }];

  for (const raw of text.split('\n')) {
    const m = /^(\s*)-> (.*)$/.exec(raw);
    if (!m) {
      // A continuation of the previous line (rare: very long conditions); append it.
      const top = stack.at(-1)!.node;
      if (raw.trim() && top !== root) top.operation += ` ${raw.trim()}`;
      continue;
    }
    const depth = Math.floor(m[1]!.length / 4);
    let rest = m[2]!;
    const node: PlanNode = { operation: '', children: [] };

    const actual = ACTUAL.exec(rest);
    if (actual) {
      node.actualFirstMs = Number(actual[1]);
      node.actualLastMs = Number(actual[2]);
      node.actualRows = Number(actual[3]);
      node.loops = Number(actual[4]);
      rest = rest.replace(ACTUAL, '');
    }
    if (NEVER.test(rest)) {
      node.neverExecuted = true;
      rest = rest.replace(NEVER, '');
    }
    const cost = COST.exec(rest);
    if (cost) {
      node.cost = Number(cost[2] ?? cost[1]);
      node.rows = Number(cost[3]);
      rest = rest.replace(COST, '');
    }
    node.operation = rest.trim();

    while (stack.length > 1 && stack.at(-1)!.depth >= depth) stack.pop();
    stack.at(-1)!.node.children.push(node);
    stack.push({ depth, node });
  }
  // A single top iterator is the plan itself.
  return root.children.length === 1 ? root.children[0]! : root;
}

/** Text outside quotes, so a ? inside a string literal doesn't count as a placeholder. */
const unquoted = (sql: string) => sql.replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`(?:[^`]|``)*`/g, '');

/**
 * EXPLAIN one statement as an iterator tree. With `analyze` the statement
 * really runs (MySQL only allows that for reads), inside a transaction that
 * is always rolled back. The pool refuses multiple statements, so exactly
 * one runs.
 */
export async function explainQuery(ctx: DbContext, sql: string, analyze: boolean): Promise<ExplainResponse> {
  const text = sql.trim().replace(/;\s*$/, '');
  if (!text) throw new UserError('Nothing to explain');
  if (/^explain\b/i.test(stripLeadingComments(text))) throw new UserError('Leave out EXPLAIN: mysqldeck adds it for you.');
  if (splitStatements(text).length !== 1)
    throw new UserError('Explain one statement at a time: select it in the editor first.');
  if (/\?/.test(unquoted(text)))
    throw new UserError('This query has ? placeholders (it is a normalized digest). Replace them with real values first.');

  const conn = await ctx.pool.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const started = performance.now();
    let out: string;
    try {
      const r = await queryRaw(conn, `EXPLAIN ${analyze ? 'ANALYZE' : 'FORMAT=TREE'} ${text}`);
      out = r.rows.map((row) => row[0] ?? '').join('\n');
    } catch (e) {
      const err = e as Error & { errno?: number };
      // 1235: "This version of MySQL doesn't yet support …" (FORMAT=TREE before 8.0.16, ANALYZE before 8.0.18, MariaDB).
      if (err.errno === 1235 || /FORMAT=TREE|syntax.*(ANALYZE|TREE)/i.test(err.message))
        throw new UserError('Plan trees need MySQL 8.0.18 or later (MariaDB is not supported here).');
      throw e;
    } finally {
      await conn.query('ROLLBACK').catch(() => {});
    }
    const ms = performance.now() - started;
    if (!out.trim()) throw new UserError('MySQL returned no plan');
    return { plan: parseTreePlan(out), text: out, analyzed: analyze, ms };
  } finally {
    conn.release();
  }
}

const SORT_SQL: Record<StatementSort, string> = {
  total: 'SUM_TIMER_WAIT',
  mean: 'AVG_TIMER_WAIT',
  calls: 'COUNT_STAR',
  rows: 'SUM_ROWS_SENT',
};

/** Timer columns are picoseconds. */
const PS_PER_MS = 1e9;

async function digestState(ctx: DbContext): Promise<'ok' | 'disabled' | 'off'> {
  const [r] = await queryObjects<{ ps: string }>(ctx.pool, 'SELECT @@performance_schema AS ps');
  if (r?.ps !== '1') return 'off';
  const [c] = await queryObjects<{ enabled: string }>(
    ctx.pool,
    `SELECT enabled FROM performance_schema.setup_consumers WHERE name = 'statements_digest'`,
  );
  return c?.enabled === 'YES' ? 'ok' : 'disabled';
}

/**
 * The most expensive statements in this database, from performance_schema's
 * digest summary. mysqldeck's own catalog and status queries are left out.
 */
export async function listStatements(ctx: DbContext, sort: StatementSort, limit: number): Promise<StatementsResponse> {
  let state: Awaited<ReturnType<typeof digestState>>;
  try {
    state = await digestState(ctx);
  } catch {
    return { status: 'unavailable', statements: [], totalMs: 0 };
  }
  if (state !== 'ok') return { status: state, statements: [], totalMs: 0 };

  const { version } = await serverFlavor(ctx);
  const sample = version >= 80003 ? 'QUERY_SAMPLE_TEXT' : 'NULL';
  const own = `DIGEST_TEXT IS NOT NULL
    AND DIGEST_TEXT NOT LIKE '%information\\_schema%' AND DIGEST_TEXT NOT LIKE '%performance\\_schema%'
    AND DIGEST_TEXT NOT REGEXP '^(SHOW|SET|USE|START TRANSACTION|COMMIT|ROLLBACK|SELECT @@|SELECT VERSION|EXPLAIN)'`;
  try {
    const rows = await queryObjects<{
      id: string;
      query: string;
      calls: string;
      total: string;
      mean: string;
      rows_sent: string;
      examined: string;
      no_index: string;
      tmp_disk: string;
      sample: string | null;
      all_total: string;
    }>(
      ctx.pool,
      `SELECT DIGEST AS id, DIGEST_TEXT AS query, COUNT_STAR AS calls, SUM_TIMER_WAIT AS total, AVG_TIMER_WAIT AS mean,
              SUM_ROWS_SENT AS rows_sent, SUM_ROWS_EXAMINED AS examined,
              SUM_NO_INDEX_USED + SUM_NO_GOOD_INDEX_USED AS no_index, SUM_CREATED_TMP_DISK_TABLES AS tmp_disk,
              ${sample} AS sample,
              (SELECT SUM(SUM_TIMER_WAIT) FROM performance_schema.events_statements_summary_by_digest
                WHERE SCHEMA_NAME = ? AND ${own}) AS all_total
       FROM performance_schema.events_statements_summary_by_digest
       WHERE SCHEMA_NAME = ? AND ${own}
       ORDER BY ${SORT_SQL[sort]} DESC
       LIMIT ${Math.max(1, Math.min(limit, 200))}`,
      [ctx.database, ctx.database],
    );
    return {
      status: 'ok',
      totalMs: Number(rows[0]?.all_total ?? 0) / PS_PER_MS,
      statements: rows.map((r) => ({
        id: r.id,
        query: r.query,
        calls: Number(r.calls),
        totalMs: Number(r.total) / PS_PER_MS,
        meanMs: Number(r.mean) / PS_PER_MS,
        rows: Number(r.rows_sent),
        rowsExamined: Number(r.examined),
        noIndexCalls: Number(r.no_index),
        tempDiskTables: Number(r.tmp_disk),
        sample: r.sample || null,
      })),
    };
  } catch (e) {
    if ((e as { errno?: number }).errno === 1142) return { status: 'unavailable', statements: [], totalMs: 0 };
    throw e;
  }
}

/** Turn on the statements_digest consumer (performance_schema itself can only be enabled at startup). */
export async function enableStatements(ctx: DbContext): Promise<{ ok: true; message: string }> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  const state = await digestState(ctx);
  if (state === 'off')
    throw new UserError('performance_schema is off. Start MySQL with performance_schema=ON to collect query statistics.');
  await exec(ctx.pool, `UPDATE performance_schema.setup_consumers SET enabled = 'YES' WHERE name = 'statements_digest'`);
  return { ok: true, message: 'Statement statistics are being collected' };
}

export async function resetStatements(ctx: DbContext): Promise<{ ok: true; message: string }> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  await exec(ctx.pool, 'TRUNCATE TABLE performance_schema.events_statements_summary_by_digest');
  return { ok: true, message: 'Query statistics reset (for every database on the server)' };
}

/** Cancel a connection's running statement (KILL QUERY), or close the connection (KILL), if it uses this database. */
export async function signalSession(
  ctx: DbContext,
  pid: number,
  terminate: boolean,
): Promise<{ ok: true; message: string }> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  const rows = await queryObjects<{ id: string }>(
    ctx.pool,
    'SELECT id FROM information_schema.processlist WHERE id = ? AND db = ? AND id <> CONNECTION_ID()',
    [pid, ctx.database],
  );
  if (!rows.length) throw new UserError('That connection has already ended.', 404);
  await exec(ctx.pool, `${terminate ? 'KILL' : 'KILL QUERY'} ${Math.trunc(pid)}`);
  return { ok: true, message: terminate ? `Closed connection ${pid}` : `Cancelled the statement on connection ${pid}` };
}
