import type { Context } from 'hono';
import type { ApiErrorBody } from '../../shared/types.js';
import { UserError } from '../../db/errors.js';

/** A MySQL server error as mysql2 raises it. */
interface MysqlError extends Error {
  code?: string;
  errno?: number;
  sqlState?: string;
  sqlMessage?: string;
  /** Added by mysqldeck: where in the SQL (editor) or dump (restore) it happened. */
  position?: number;
  detail?: string;
}

/** Errors that mean "fix your request/SQL", not "mysqldeck is broken". */
const isServerError = (e: MysqlError) => typeof e.errno === 'number' && typeof e.sqlState === 'string';

/** Connection-level problems: worth showing, but they're about reaching MySQL. */
const CONNECTION_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'ECONNRESET']);

const HINTS: Record<number, string> = {
  1045: 'Check the user name and password in the connection string.',
  1142: 'The account mysqldeck connects as lacks this privilege.',
  1227: 'The account mysqldeck connects as lacks this privilege.',
  1451: 'Other rows reference this one through a foreign key. Delete or change those first.',
  1452: 'The value must match an existing row in the referenced table.',
  1792: 'mysqldeck is running in --readonly mode.',
};

/** Map mysqldeck's own and MySQL's errors to responses; anything else becomes a logged 500. */
export function mapError(err: Error, c: Context): Response | undefined {
  if (err instanceof UserError) {
    return c.json<ApiErrorBody>({ error: err.message }, err.status);
  }

  const e = err as MysqlError;
  if (isServerError(e)) {
    return c.json<ApiErrorBody>(
      {
        error: e.sqlMessage ?? e.message,
        detail: e.detail,
        hint: HINTS[e.errno!],
        position: e.position === undefined ? undefined : String(e.position),
        code: `${e.code ?? 'ER'} (${e.errno})`,
      },
      400,
    );
  }
  if (e.code && CONNECTION_CODES.has(e.code)) {
    return c.json<ApiErrorBody>({ error: `Lost the connection to MySQL: ${e.message}`, code: e.code }, 502);
  }
  return undefined;
}
