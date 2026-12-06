import type { LiveActivity, LiveSample } from '../shared/types.js';
import { queryObjects, type DbContext } from './client.js';
import { connectionCounts, globalStatus } from './status.js';

const COUNTERS = [
  'Questions',
  'Handler_commit',
  'Handler_rollback',
  'Innodb_rows_read',
  'Innodb_rows_inserted',
  'Innodb_rows_updated',
  'Innodb_rows_deleted',
  'Innodb_buffer_pool_read_requests',
  'Innodb_buffer_pool_reads',
] as const;

interface Counters {
  t: number;
  queries: number;
  commits: number;
  rollbacks: number;
  rowsRead: number;
  rowsWritten: number;
  requests: number;
  diskReads: number;
}

interface ActivityRow {
  id: string;
  user: string | null;
  host: string | null;
  db: string | null;
  command: string;
  time: string | null;
  state: string | null;
  query: string | null;
  in_trx: string | null;
}

/** Most to least capable: leave out mysqldeck's own sessions, flag open transactions. */
const ACTIVITY_QUERIES = [
  `SELECT p.id, p.user, p.host, p.db, p.command, p.time, p.state, LEFT(p.info, 500) AS query,
          EXISTS(SELECT 1 FROM information_schema.innodb_trx t WHERE t.trx_mysql_thread_id = p.id) AS in_trx
   FROM information_schema.processlist p
   WHERE p.db = ? AND p.id <> CONNECTION_ID() AND p.command NOT IN ('Daemon', 'Binlog Dump', 'Binlog Dump GTID')
     AND p.id NOT IN (SELECT a.processlist_id FROM performance_schema.session_connect_attrs a
                      WHERE a.attr_name = 'program_name' AND a.attr_value = 'mysqldeck')
   ORDER BY p.command = 'Sleep', p.time DESC LIMIT 50`,
  `SELECT p.id, p.user, p.host, p.db, p.command, p.time, p.state, LEFT(p.info, 500) AS query, 0 AS in_trx
   FROM information_schema.processlist p
   WHERE p.db = ? AND p.id <> CONNECTION_ID() AND p.command NOT IN ('Daemon', 'Binlog Dump', 'Binlog Dump GTID')
   ORDER BY p.command = 'Sleep', p.time DESC LIMIT 50`,
];

/**
 * Samples SHOW GLOBAL STATUS and the process list and turns the cumulative
 * counters into per-second rates between consecutive calls.
 */
export function createLiveSampler(ctx: DbContext) {
  let prev: Counters | null = null;
  let activityQuery = 0;

  const activity = async (): Promise<ActivityRow[]> => {
    for (;;) {
      try {
        return await queryObjects<ActivityRow>(ctx.pool, ACTIVITY_QUERIES[activityQuery]!, [ctx.database]);
      } catch (e) {
        if (activityQuery >= ACTIVITY_QUERIES.length - 1) throw e;
        activityQuery++; // no performance_schema or PROCESS privilege: fall back for good
      }
    }
  };

  return async function sample(): Promise<LiveSample> {
    const [status, conns, rows] = await Promise.all([
      globalStatus(ctx.pool, COUNTERS),
      connectionCounts(ctx.pool, ctx.database),
      activity(),
    ]);

    const now: Counters = {
      t: Date.now(),
      queries: status.Questions,
      commits: status.Handler_commit,
      rollbacks: status.Handler_rollback,
      rowsRead: status.Innodb_rows_read,
      rowsWritten: status.Innodb_rows_inserted + status.Innodb_rows_updated + status.Innodb_rows_deleted,
      requests: status.Innodb_buffer_pool_read_requests,
      diskReads: status.Innodb_buffer_pool_reads,
    };

    const last = prev;
    prev = now;
    const secs = last ? Math.max((now.t - last.t) / 1000, 0.001) : 1;
    // Counters go back to 0 after FLUSH STATUS or a restart; clamp rates at 0.
    const delta = (key: keyof Omit<Counters, 't'>) => (last ? Math.max(now[key] - last[key], 0) : 0);
    const rate = (key: keyof Omit<Counters, 't'>) => delta(key) / secs;
    const requests = delta('requests');

    return {
      type: 'sample',
      t: now.t,
      connections: conns,
      queriesPerSec: rate('queries'),
      commitsPerSec: rate('commits'),
      rollbacksPerSec: rate('rollbacks'),
      rowsReadPerSec: rate('rowsRead'),
      rowsWrittenPerSec: rate('rowsWritten'),
      cacheHitRatio: requests > 0 ? Math.max(0, 1 - delta('diskReads') / requests) : null,
      activity: rows.map((a): LiveActivity => {
        const sleeping = a.command === 'Sleep';
        return {
          pid: Number(a.id),
          user: a.user,
          db: a.db,
          client: a.host,
          state: !sleeping ? 'active' : a.in_trx === '1' ? 'idle in transaction' : 'idle',
          command: a.command,
          waitEvent: a.state || null,
          durationSeconds: a.time === null ? null : Number(a.time),
          query: a.query ?? '',
        };
      }),
    };
  };
}
