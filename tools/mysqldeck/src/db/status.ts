import type mysql from 'mysql2/promise';
import { queryObjects } from './client.js';

/** SHOW GLOBAL STATUS for the given counters, as numbers (missing ones are 0). Works on MySQL and MariaDB. */
export async function globalStatus<K extends string>(
  pool: mysql.Pool,
  names: readonly K[],
): Promise<Record<K, number>> {
  const rows = await queryObjects<{ Variable_name: string; Value: string }>(
    pool,
    `SHOW GLOBAL STATUS WHERE Variable_name IN (?)`,
    [names],
  );
  const out = Object.fromEntries(names.map((n) => [n, 0])) as Record<K, number>;
  const lower = new Map(names.map((n) => [n.toLowerCase(), n]));
  for (const r of rows) {
    const k = lower.get(r.Variable_name.toLowerCase());
    if (k) out[k] = Number(r.Value) || 0;
  }
  return out;
}

export interface ConnectionCounts {
  total: number;
  active: number;
  idle: number;
  idleInTransaction: number;
  max: number;
}

/**
 * Connections using one database, from the process list. Without the PROCESS
 * privilege MySQL only shows your own, which is still a sensible answer.
 */
export async function connectionCounts(pool: mysql.Pool, database: string): Promise<ConnectionCounts> {
  const [counts, trx, max] = await Promise.all([
    queryObjects<{ total: string; active: string; idle: string }>(
      pool,
      `SELECT COUNT(*) AS total, COALESCE(SUM(command <> 'Sleep'), 0) AS active, COALESCE(SUM(command = 'Sleep'), 0) AS idle
       FROM information_schema.processlist WHERE db = ? AND command NOT IN ('Daemon', 'Binlog Dump', 'Binlog Dump GTID')`,
      [database],
    ),
    // Sleeping with a transaction open: holds locks and snapshots while doing nothing.
    queryObjects<{ n: string }>(
      pool,
      `SELECT COUNT(*) AS n FROM information_schema.innodb_trx t
       JOIN information_schema.processlist p ON p.id = t.trx_mysql_thread_id
       WHERE p.db = ? AND p.command = 'Sleep'`,
      [database],
    ).catch(() => [{ n: '0' }]),
    queryObjects<{ max: string }>(pool, 'SELECT @@max_connections AS max'),
  ]);
  const c = counts[0]!;
  const idleTx = Number(trx[0]?.n ?? 0);
  return {
    total: Number(c.total),
    active: Number(c.active),
    idle: Number(c.idle) - idleTx,
    idleInTransaction: idleTx,
    max: Number(max[0]!.max),
  };
}
