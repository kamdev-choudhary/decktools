import type { DbStats, TableStats } from '../shared/types.js';
import { queryObjects, type DbContext } from './client.js';
import { relKind } from './introspect.js';
import { connectionCounts, globalStatus } from './status.js';

const num = (v: string | null | undefined): number => (v === null || v === undefined ? 0 : Number(v));
const numOrNull = (v: string | null | undefined): number | null => (v === null || v === undefined ? null : Number(v));

const COUNTERS = [
  'Uptime',
  'Questions',
  'Slow_queries',
  'Handler_commit',
  'Handler_rollback',
  'Innodb_rows_inserted',
  'Innodb_rows_updated',
  'Innodb_rows_deleted',
  'Innodb_rows_read',
  'Innodb_buffer_pool_read_requests',
  'Innodb_buffer_pool_reads',
  'Innodb_deadlocks',
  'Created_tmp_tables',
  'Created_tmp_disk_tables',
] as const;

interface TableRow {
  name: string;
  type: string;
  engine: string | null;
  rows: string | null;
  data: string | null;
  idx: string | null;
  free: string | null;
  auto_increment: string | null;
  update_time: string | null;
  collation: string | null;
  index_count: string | null;
}

/** MySQL's DATETIME text ("2026-01-02 03:04:05") as ISO, in the server's time zone (treated as local). */
const iso = (v: string | null): string | null => (v ? new Date(v.replace(' ', 'T')).toISOString() : null);

export async function getStats(ctx: DbContext): Promise<DbStats> {
  const [status, server, conns, tables, deadlocks, io] = await Promise.all([
    globalStatus(ctx.pool, COUNTERS),
    queryObjects<{ version: string; charset: string; collation: string; size: string | null }>(
      ctx.pool,
      `SELECT VERSION() AS version, @@character_set_database AS charset, @@collation_database AS collation,
              (SELECT SUM(data_length + index_length) FROM information_schema.tables WHERE table_schema = DATABASE()) AS size`,
    ),
    connectionCounts(ctx.pool, ctx.database),
    queryObjects<TableRow>(
      ctx.pool,
      `SELECT t.table_name AS name, t.table_type AS type, t.engine, t.table_rows AS \`rows\`,
              t.data_length AS data, t.index_length AS idx, t.data_free AS free, t.auto_increment,
              t.update_time, t.table_collation AS collation,
              (SELECT COUNT(DISTINCT s.index_name) FROM information_schema.statistics s
                WHERE s.table_schema = t.table_schema AND s.table_name = t.table_name) AS index_count
       FROM information_schema.tables t
       WHERE t.table_schema = ?
       ORDER BY COALESCE(t.data_length, 0) + COALESCE(t.index_length, 0) DESC, t.table_name`,
      [ctx.database],
    ),
    // MySQL keeps the deadlock count in innodb_metrics; MariaDB has a status variable (read above).
    queryObjects<{ n: string }>(ctx.pool, `SELECT count AS n FROM information_schema.innodb_metrics WHERE name = 'lock_deadlocks'`)
      .then((r) => numOrNull(r[0]?.n))
      .catch(() => null),
    // Rows read by full scans vs through an index, per table, since restart.
    queryObjects<{ name: string; scans: string | null; idx: string | null }>(
      ctx.pool,
      `SELECT object_name AS name, SUM(IF(index_name IS NULL, count_read, 0)) AS scans,
              SUM(IF(index_name IS NULL, 0, count_read)) AS idx
       FROM performance_schema.table_io_waits_summary_by_index_usage
       WHERE object_schema = ? GROUP BY object_name`,
      [ctx.database],
    ).catch(() => null),
  ]);

  const s = server[0]!;
  const ioByTable = new Map((io ?? []).map((r) => [r.name, r]));
  const requests = status.Innodb_buffer_pool_read_requests;
  const diskReads = status.Innodb_buffer_pool_reads;

  return {
    sizeBytes: num(s.size),
    uptimeSeconds: status.Uptime,
    serverVersion: s.version,
    charset: s.charset,
    collation: s.collation,
    connections: conns,
    cacheHitRatio: requests > 0 ? Math.max(0, 1 - diskReads / requests) : null,
    transactions: { commits: status.Handler_commit, rollbacks: status.Handler_rollback },
    rowsTotal: {
      inserted: status.Innodb_rows_inserted,
      updated: status.Innodb_rows_updated,
      deleted: status.Innodb_rows_deleted,
      read: status.Innodb_rows_read,
    },
    queries: status.Questions,
    slowQueries: status.Slow_queries,
    deadlocks: deadlocks ?? (status.Innodb_deadlocks || null),
    tempTables: status.Created_tmp_tables,
    tempDiskTables: status.Created_tmp_disk_tables,
    tables: tables.map((t): TableStats => {
      const kind = relKind(t.type);
      const tableBytes = num(t.data);
      const indexBytes = num(t.idx);
      const usage = io ? ioByTable.get(t.name) : undefined;
      return {
        schema: ctx.database,
        name: t.name,
        kind,
        rows: num(t.rows),
        tableBytes,
        indexBytes,
        totalBytes: tableBytes + indexBytes,
        freeBytes: num(t.free),
        indexCount: num(t.index_count),
        engine: t.engine,
        collation: t.collation,
        autoIncrement: numOrNull(t.auto_increment),
        updatedAt: iso(t.update_time),
        fullScans: io && kind === 'r' ? num(usage?.scans) : null,
        indexReads: io && kind === 'r' ? num(usage?.idx) : null,
      };
    }),
  };
}
