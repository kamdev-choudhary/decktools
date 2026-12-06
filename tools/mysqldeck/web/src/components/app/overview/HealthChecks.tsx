import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Activity, AlertTriangle, CheckCircle2, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import type { DbStats } from '@shared/types';
import { api } from '@/api/client';
import { keys } from '@/api/hooks';
import { Button } from '@deck/ui/components/button';
import { errorMessage, Spinner } from '../feedback';
import { formatBytes, formatNumber, formatPercent } from '@/lib/format';
import { tableHref } from '@/lib/router';

interface Finding {
  title: string;
  detail: string;
  tables?: { schema: string; name: string }[];
  /** A one-click fix for the listed tables. */
  fix?: 'analyze' | 'optimize';
}

const MB = 1024 * 1024;

/** Simple, explainable heuristics over MySQL's status counters and table statistics. */
function findings(stats: DbStats): Finding[] {
  const out: Finding[] = [];
  const tables = stats.tables.filter((t) => t.kind === 'r');

  if (stats.cacheHitRatio !== null && stats.cacheHitRatio < 0.99 && stats.queries > 10_000) {
    out.push({
      title: `Buffer pool hit ratio is ${formatPercent(stats.cacheHitRatio)}`,
      detail:
        'Below 99% means many InnoDB reads go to disk. A larger innodb_buffer_pool_size, or fewer full scans, would help.',
    });
  }

  if (stats.connections.idleInTransaction > 0) {
    out.push({
      title: `${stats.connections.idleInTransaction} connection(s) idle in transaction`,
      detail:
        'Open transactions hold row locks and keep old row versions (undo) alive. Check for clients that forget to commit.',
    });
  }

  const fragmented = tables.filter((t) => t.freeBytes > 10 * MB && t.freeBytes > 0.2 * (t.tableBytes + t.indexBytes));
  if (fragmented.length) {
    out.push({
      title: `${fragmented.length} table(s) with a lot of unused space`,
      detail: `${formatBytes(fragmented.reduce((s, t) => s + t.freeBytes, 0))} allocated but free, usually after big deletes. OPTIMIZE TABLE rebuilds them and gives it back (InnoDB does it online).`,
      tables: fragmented,
      fix: 'optimize',
    });
  }

  const scanHeavy = tables.filter(
    (t) => t.rows > 10_000 && (t.fullScans ?? 0) > 100_000 && (t.fullScans ?? 0) > 10 * Math.max(t.indexReads ?? 0, 1),
  );
  if (scanHeavy.length) {
    out.push({
      title: `${scanHeavy.length} large table(s) mostly read by full scans`,
      detail:
        'Over 10k rows, and far more rows read by scanning than through an index since the server started. They may be missing an index.',
      tables: scanHeavy,
    });
  }

  const indexHeavy = tables.filter((t) => t.indexBytes > MB && t.indexBytes > 3 * t.tableBytes);
  if (indexHeavy.length) {
    out.push({
      title: `${indexHeavy.length} table(s) with indexes 3× larger than the data`,
      detail: `Unused or overlapping indexes slow down writes. ${formatBytes(indexHeavy.reduce((s, t) => s + t.indexBytes, 0))} of index on these.`,
      tables: indexHeavy,
    });
  }

  const notInnodb = tables.filter((t) => t.engine && !/^innodb$/i.test(t.engine));
  if (notInnodb.length) {
    out.push({
      title: `${formatNumber(notInnodb.length)} table(s) not using InnoDB`,
      detail:
        'Engines such as MyISAM have no transactions, foreign keys or crash recovery, and lock the whole table on writes. ALTER TABLE … ENGINE=InnoDB converts them.',
      tables: notInnodb,
    });
  }

  if (stats.tempTables > 1000 && stats.tempDiskTables / stats.tempTables > 0.25) {
    out.push({
      title: `${formatPercent(stats.tempDiskTables / stats.tempTables)} of temporary tables went to disk`,
      detail:
        'GROUP BY, DISTINCT and UNION over big results spill to disk when they outgrow tmp_table_size. Check the heaviest queries below.',
    });
  }

  if (stats.deadlocks) {
    out.push({
      title: `${formatNumber(stats.deadlocks)} deadlock(s) since the server started`,
      detail: 'Transactions locked each other and one was rolled back. SHOW ENGINE INNODB STATUS shows the latest one.',
    });
  }

  return out;
}

function FixButton({
  db,
  action,
  tables,
}: {
  db: string;
  action: 'analyze' | 'optimize';
  tables: { schema: string; name: string }[];
}) {
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: () =>
      api.maintenance(
        db,
        action,
        tables.map((t) => ({ schema: t.schema, table: t.name })),
      ),
    onSuccess: (res) => {
      if (res.failed.length)
        toast.warning(res.message, {
          description: res.failed
            .slice(0, 3)
            .map((f) => `${f.table}: ${f.error}`)
            .join('\n'),
        });
      else toast.success(res.message);
      void qc.invalidateQueries({ queryKey: keys.stats(db) });
    },
    onError: (e) =>
      toast.error(`${action === 'optimize' ? 'Optimize' : 'Analyze'} failed`, { description: errorMessage(e) }),
  });
  const Icon = action === 'optimize' ? Sparkles : Activity;
  const n = tables.length;
  return (
    <Button
      variant="outline"
      size="sm"
      className="mt-1.5 h-7 text-xs"
      disabled={run.isPending}
      onClick={() => run.mutate()}
    >
      {run.isPending ? <Spinner /> : <Icon />}
      {run.isPending
        ? `${action === 'optimize' ? 'Optimizing' : 'Analyzing'} ${n} table${n === 1 ? '' : 's'}…`
        : `${action === 'optimize' ? 'Optimize' : 'Analyze'} ${n === 1 ? 'it' : n === 2 ? 'both' : `all ${n}`}`}
    </Button>
  );
}

function TableChips({ db, tables }: { db: string; tables: { schema: string; name: string }[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? tables : tables.slice(0, 5);
  return (
    <div className="flex max-h-48 flex-wrap gap-1 overflow-y-auto pt-0.5">
      {shown.map((t) => (
        <a
          key={`${t.schema}.${t.name}`}
          href={tableHref(db, t.schema, t.name)}
          className="rounded border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          {t.name}
        </a>
      ))}
      {tables.length > 5 && (
        <button
          type="button"
          onClick={() => setAll((v) => !v)}
          className="px-1 py-0.5 text-[11px] text-muted-foreground hover:text-foreground hover:underline"
        >
          {all ? 'Show less' : `+${tables.length - 5} more`}
        </button>
      )}
    </div>
  );
}

export function HealthChecks({ db, stats }: { db: string; stats: DbStats }) {
  const list = findings(stats);

  if (!list.length) {
    return (
      <div className="flex items-start gap-3 rounded-md p-1 text-sm">
        <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
        <div>
          <div className="font-medium">No issues found</div>
          <p className="text-muted-foreground">
            Buffer pool, connections, free space and index usage all look healthy.
          </p>
        </div>
      </div>
    );
  }

  return (
    <ul className="space-y-4">
      {list.map((f) => (
        <li key={f.title} className="flex items-start gap-3 text-sm">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-label="Warning" />
          <div className="min-w-0 space-y-1">
            <div className="font-medium">{f.title}</div>
            <p className="text-xs text-muted-foreground">{f.detail}</p>
            {f.tables && <TableChips db={db} tables={f.tables} />}
            {f.fix && f.tables && <FixButton db={db} action={f.fix} tables={f.tables} />}
          </div>
        </li>
      ))}
    </ul>
  );
}
