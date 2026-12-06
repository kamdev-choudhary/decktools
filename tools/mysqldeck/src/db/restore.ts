import { Transform, type Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import type { ResultSetHeader } from 'mysql2/promise';
import type { RestoreResponse } from '../shared/export.js';
import type { DbContext } from './client.js';
import { UserError } from './errors.js';
import { READONLY_MESSAGE } from './rows.js';
import { quoteIdent, ScriptScanner, statementKeyword, stripLeadingComments } from './sql.js';

export interface RestoreOptions {
  gzip: boolean;
  /** Wrap the restore in one transaction. DDL still commits implicitly in MySQL. */
  singleTransaction: boolean;
  /** Skip account and privilege statements and strip DEFINER clauses (they fail when the dump's accounts don't exist here). */
  skipOwnership: boolean;
}

const ACCOUNT_STATEMENT =
  /^(grant|revoke|create\s+(user|role)|alter\s+user|drop\s+(user|role)|rename\s+user|set\s+password|set\s+default\s+role)\b/i;
/**
 * mysqldump's replication bookkeeping: GTID_PURGED rewrites server state (and
 * fails on a server with its own history), SQL_LOG_BIN=0 would hide the
 * restore from replicas. Neither belongs in loading data.
 */
const REPLICATION_STATE = /^set\s+@@(global\.gtid_purged|session\.sql_log_bin)\b/i;
/** Statements that would leave the database the restore was started in. */
const SWITCHES_DATABASE = /^(use\b|create\s+(database|schema)\b)/i;
/** DEFINER=`user`@`host` (or 'user'@'host', user@host, CURRENT_USER) in CREATE VIEW/TRIGGER/ROUTINE/EVENT. */
const DEFINER = /\bDEFINER\s*=\s*(?:CURRENT_USER(?:\(\))?|(?:`(?:[^`]|``)*`|'(?:[^'\\]|\\.|'')*'|[\w.$-]+)@(?:`(?:[^`]|``)*`|'(?:[^'\\]|\\.|'')*'|[\w.%$:-]+))\s*/i;

/** Remove the DEFINER clause near the start of a CREATE statement so it defaults to the restoring account. */
export function stripDefiner(sql: string): string {
  const head = sql.slice(0, 600);
  if (!DEFINER.test(head)) return sql;
  return head.replace(DEFINER, '') + sql.slice(600);
}

/** Attach "where in the dump" context to a MySQL error. */
function annotate(err: unknown, line: number, sql: string): unknown {
  const e = err as Error & { sqlMessage?: string; detail?: string };
  if (e && e.sqlMessage) {
    const snippet = sql.trim().replace(/\s+/g, ' ').slice(0, 160);
    e.detail = `line ${line} of the dump: ${snippet}${snippet.length >= 160 ? '…' : ''}`;
  }
  return err;
}

/** Execute a mysql-client style script (mysqldump output) from a stream, statement by statement. */
export async function restoreScript(ctx: DbContext, body: Readable, opts: RestoreOptions): Promise<RestoreResponse> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);

  // Count bytes in a pass-through stage: a 'data' listener on `body` would
  // start it flowing before the parser is attached and lose data.
  let bytes = 0;
  const counted = body.pipe(
    new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        cb(null, chunk);
      },
    }),
  );
  body.on('error', (e) => counted.destroy(e));
  const source: Readable = opts.gzip ? counted.pipe(createGunzip()) : counted;
  if (opts.gzip) counted.on('error', (e) => source.destroy(e));
  source.setEncoding('utf8');

  const started = performance.now();
  const scanner = new ScriptScanner();
  const conn = await ctx.pool.getConnection();
  const result: RestoreResponse = { statements: 0, skipped: 0, rows: 0, ms: 0, bytes: 0 };

  const run = async (statements: { sql: string; line: number }[]) => {
    for (const st of statements) {
      const head = stripLeadingComments(st.sql);
      if (!head) continue;
      if (
        SWITCHES_DATABASE.test(head) ||
        REPLICATION_STATE.test(head) ||
        (opts.skipOwnership && ACCOUNT_STATEMENT.test(head))
      ) {
        result.skipped++;
        continue;
      }
      const sql = opts.skipOwnership && /^(create|alter)\b/i.test(head) ? stripDefiner(st.sql) : st.sql;
      try {
        const [res] = await conn.query(sql);
        if (statementKeyword(head) === 'INSERT' || statementKeyword(head) === 'REPLACE')
          result.rows += (res as ResultSetHeader).affectedRows ?? 0;
        result.statements++;
      } catch (e) {
        // Settings the account may not change (GTID_PURGED, SQL_LOG_BIN…) or this server doesn't know: skip them.
        const errno = (e as { errno?: number }).errno;
        if (/^set\b/i.test(head) && (errno === 1227 || errno === 1193 || errno === 1229 || errno === 1238)) {
          result.skipped++;
          continue;
        }
        throw annotate(e, st.line, st.sql);
      }
    }
  };

  try {
    await conn.query(`USE ${quoteIdent(ctx.database)}`);
    if (opts.singleTransaction) await conn.query('START TRANSACTION');
    for await (const chunk of source) await run(scanner.push(chunk as string, false));
    await run(scanner.push('', true));
    if (opts.singleTransaction) await conn.query('COMMIT');
    return { ...result, ms: performance.now() - started, bytes };
  } catch (err) {
    if (opts.singleTransaction) await conn.query('ROLLBACK').catch(() => {});
    if ((err as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE') throw new UserError('Upload was cancelled.');
    if ((err as NodeJS.ErrnoException).code === 'Z_DATA_ERROR') throw new UserError('The file is not valid gzip.');
    throw err;
  } finally {
    // The script changed session settings (FOREIGN_KEY_CHECKS, SQL_MODE, user variables…):
    // never hand this connection to anyone else.
    conn.destroy();
    source.destroy();
  }
}
