import mysql from 'mysql2/promise';
import type { Connection as CoreConnection } from 'mysql2';
import type { FieldPacket, PoolOptions, ResultSetHeader } from 'mysql2/promise';
import type { Cell } from '../shared/types.js';

export interface DbConfig {
  /** Connection settings for one database (host, user, password, ssl…). */
  client: PoolOptions;
  /** Open every session READ ONLY and refuse edits. */
  readonly: boolean;
  /** Cap on rows returned by any single query. */
  maxRows: number;
}

export interface DbContext {
  /** Single-statement pool used for everything mysqldeck builds itself. */
  pool: mysql.Pool;
  /** Lazily created pool that accepts multi-statement scripts (SQL editor, restore). */
  scriptPool: () => mysql.Pool;
  /** The database this context is bound to. */
  database: string;
  readonly: boolean;
  maxRows: number;
}

/** Text and blob wire types: returned as Buffers, then decoded by charset. */
const BYTES = new Set(['STRING', 'VAR_STRING', 'VARCHAR', 'BLOB', 'TINY_BLOB', 'MEDIUM_BLOB', 'LONG_BLOB']);
const BINARY_CHARSET = 63;

/**
 * Return every value as MySQL renders it as text, so display stays faithful
 * (no Date timezone shifts, no BIGINT/DECIMAL precision loss) and what the UI
 * shows can be sent back. Binary data becomes 0x… hex, BIT a decimal number.
 */
export const typeCast: NonNullable<PoolOptions['typeCast']> = (field, next) => {
  if (field.type === 'BIT') {
    const b = field.buffer();
    return b === null ? null : BigInt(`0x${b.toString('hex') || '0'}`).toString();
  }
  if (field.type === 'GEOMETRY') {
    const b = field.buffer();
    return b === null ? null : `0x${b.toString('hex')}`;
  }
  if (BYTES.has(field.type)) return field.buffer(); // decoded in toCells(), which knows the charset
  if (field.type === 'NULL') return next();
  return field.string();
};

/** Which result columns hold binary data (charset 63), for toCells(). */
export const binaryColumns = (fields: FieldPacket[] | undefined): boolean[] =>
  (fields ?? []).map((f) => f.characterSet === BINARY_CHARSET);

export const hex = (b: Buffer): string => `0x${b.toString('hex')}`;

/** Decode the Buffers typeCast left behind: binary columns as 0x…, text as UTF-8. */
export function toCells(row: unknown[], binary: boolean[]): Cell[] {
  return row.map((v, i) => {
    if (v === null || v === undefined) return null;
    if (Buffer.isBuffer(v)) return binary[i] ? hex(v) : v.toString('utf8');
    return String(v);
  });
}

export function createPools(config: DbConfig): Pick<DbContext, 'pool' | 'scriptPool'> & { close: () => Promise<void> } {
  const options: PoolOptions = {
    ...config.client,
    connectionLimit: 4,
    maxIdle: 2,
    idleTimeout: 30_000,
    enableKeepAlive: true,
    typeCast,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    // Tag our sessions so the live view can leave them out.
    connectAttributes: { program_name: 'mysqldeck' },
  };

  const init = (pool: mysql.Pool) => {
    // Sessions start read-only (DML and DDL fail); the SQL editor adds a statement check on top.
    pool.pool.on('connection', (conn) => {
      // Fresh table sizes and row counts (MySQL 8 caches them for a day); older servers lack it.
      conn.query('SET SESSION information_schema_stats_expiry = 0', () => {});
      // Never hand out a connection that failed to become read-only.
      if (config.readonly) conn.query('SET SESSION TRANSACTION READ ONLY', (err) => err && conn.destroy());
    });
    return pool;
  };

  const pool = init(mysql.createPool({ ...options, multipleStatements: false }));
  let script: mysql.Pool | null = null;
  const scriptPool = () =>
    (script ??= init(mysql.createPool({ ...options, connectionLimit: 2, multipleStatements: true })));

  return {
    pool,
    scriptPool,
    close: async () => {
      await Promise.allSettled([pool.end(), script?.end()]);
    },
  };
}

/** Run a statement, returning rows as arrays of raw text cells. */
export async function queryRaw(
  conn: mysql.Pool | mysql.PoolConnection,
  sql: string,
  values?: unknown[],
): Promise<{ fields: string[]; rows: Cell[][]; binary: boolean[] }> {
  const [rows, fields] = await conn.query({ sql, values, rowsAsArray: true });
  const binary = binaryColumns(fields);
  return {
    fields: (fields ?? []).map((f) => f.name),
    rows: (rows as unknown[][]).map((r) => toCells(r, binary)),
    binary,
  };
}

/**
 * Rows as objects with plain string/null values: for catalog queries written
 * by mysqldeck. Every field is also available in lower case, since MySQL 8
 * names information_schema columns in upper case (DATA_TYPE) unless aliased.
 */
export async function queryObjects<T>(
  conn: mysql.Pool | mysql.PoolConnection,
  sql: string,
  values?: unknown[],
): Promise<T[]> {
  const [rows, fields] = await conn.query({ sql, values, rowsAsArray: true });
  const names = (fields ?? []).map((f) => f.name);
  const binary = binaryColumns(fields);
  return (rows as unknown[][]).map((r) => {
    const cells = toCells(r, binary);
    const obj: Record<string, Cell> = {};
    names.forEach((n, i) => {
      obj[n] = cells[i] ?? null;
      const lower = n.toLowerCase();
      if (!(lower in obj)) obj[lower] = cells[i] ?? null;
    });
    return obj as T;
  });
}

/** Run a statement that returns no rows. */
export async function exec(
  conn: mysql.Pool | mysql.PoolConnection,
  sql: string,
  values?: unknown[],
): Promise<ResultSetHeader> {
  const [res] = await conn.query({ sql, values });
  return res as ResultSetHeader;
}

export async function withTransaction<T>(pool: mysql.Pool, fn: (conn: mysql.PoolConnection) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  try {
    await conn.query('START TRANSACTION');
    const result = await fn(conn);
    await conn.query('COMMIT');
    return result;
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * The callback-style connection under a promise one: its query() returns a
 * Query emitter with .stream(), for reading big results row by row. (mysql2's
 * typings call it a promise Connection; at runtime it is the core one.)
 */
export const coreConnection = (conn: mysql.PoolConnection): CoreConnection =>
  (conn as unknown as { connection: CoreConnection }).connection;
