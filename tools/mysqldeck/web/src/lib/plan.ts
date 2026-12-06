import type { PlanNode } from '@shared/types';

/** A plan node with derived figures for display. */
export interface AnalyzedNode {
  id: number;
  depth: number;
  node: PlanNode;
  label: string;
  detail: string | null;
  /** Inclusive time in ms (analyze) or cumulative cost (estimate). */
  total: number;
  /** Time or cost spent in this node alone. */
  self: number;
  /** self as a share of the whole plan, 0..1. */
  share: number;
  /** Actual rows per loop, or the estimate when not analyzed. */
  rows: number;
  estRows: number;
  loops: number;
  /** max(actual, estimate) / min(actual, estimate), analyze only. */
  misestimate: number | null;
  /** Figures for the details panel, in display order. */
  details: [string, string][];
  warnings: string[];
  children: AnalyzedNode[];
}

export interface PlanAnalysis {
  root: AnalyzedNode;
  flat: AnalyzedNode[];
  analyzed: boolean;
  /** Denominator for shares: execution time (ms) or root cost. */
  whole: number;
  slowest: AnalyzedNode | null;
  warnings: { node: AnalyzedNode; text: string }[];
}

const num = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const fmtInt = (n: number) => Math.round(n).toLocaleString();

/**
 * Split an iterator line into a short label and the rest:
 *   "Filter: (o.total > 100)"                 → Filter · (o.total > 100)
 *   "Index lookup on o using idx (cid=c.id)"  → Index lookup · on o using idx (cid=c.id)
 *   "Nested loop inner join"                  → Nested loop inner join
 */
export function describe(op: string): { label: string; detail: string | null } {
  const colon = /^([A-Za-z][\w -]*?): (.+)$/s.exec(op);
  if (colon) return { label: colon[1]!, detail: colon[2]! };
  const on = /^(.+?) (on|using) (.+)$/s.exec(op);
  if (on) return { label: on[1]!, detail: `${on[2]} ${on[3]}` };
  return { label: op, detail: null };
}

/** The table a scan reads, from "Table scan on orders" or "Index range scan on o using …". */
const scannedTable = (op: string): string | null => /\bscan on (\S+)/.exec(op)?.[1] ?? null;

/** MySQL EXPLAIN tree → a tree with self time, shares and warnings. */
export function analyzePlan(plan: PlanNode, analyzed: boolean): PlanAnalysis {
  let id = 0;
  const flat: AnalyzedNode[] = [];

  // Inclusive time across all loops (MySQL reports the per-loop average), or
  // cumulative cost. Steps MySQL prints no figures for (Sort, Aggregate using a
  // temporary table, …) take their children's total, so they don't read as free.
  const inclusive = (n: PlanNode, childTotal: number): number => {
    if (analyzed) return n.actualLastMs === undefined ? childTotal : num(n.actualLastMs) * Math.max(1, num(n.loops));
    return n.cost === undefined ? childTotal : n.cost;
  };

  const walk = (n: PlanNode, depth: number): AnalyzedNode => {
    const { label, detail } = describe(n.operation);
    const loops = Math.max(1, num(n.loops));
    const est = num(n.rows);
    const actual = num(n.actualRows);
    const details: [string, string][] = [['Step', n.operation]];
    if (n.cost !== undefined) details.push(['Estimated cost', String(n.cost)]);
    if (n.rows !== undefined) details.push(['Estimated rows', fmtInt(n.rows)]);
    if (n.neverExecuted) details.push(['Actual', 'never executed']);
    else if (analyzed && n.actualLastMs !== undefined) {
      details.push(['First row', `${num(n.actualFirstMs).toFixed(3)} ms`]);
      details.push(['Last row', `${num(n.actualLastMs).toFixed(3)} ms (per loop)`]);
      details.push(['Actual rows', `${fmtInt(actual)} per loop`]);
      details.push(['Loops', fmtInt(loops)]);
    }
    const me: AnalyzedNode = {
      id: id++,
      depth,
      node: n,
      label,
      detail,
      total: 0,
      self: 0,
      share: 0,
      rows: analyzed ? actual : est,
      estRows: est,
      loops,
      misestimate:
        analyzed && !n.neverExecuted && n.rows !== undefined && (actual > 0 || est > 0)
          ? Math.max(actual, est) / Math.max(Math.min(actual, est), 1)
          : null,
      details,
      warnings: [],
      children: [],
    };
    flat.push(me);
    me.children = n.children.map((c) => walk(c, depth + 1));
    const childTotal = me.children.reduce((s, c) => s + c.total, 0);
    me.total = inclusive(n, childTotal);
    me.self = Math.max(0, me.total - childTotal);
    return me;
  };

  const root = walk(plan, 0);
  const whole = Math.max(root.total, 0.001);

  for (const a of flat) {
    a.share = Math.min(1, a.self / whole);
    const op = a.node.operation;
    const read = (analyzed ? a.rows : a.estRows) * a.loops;

    const table = scannedTable(op);
    if (op.startsWith('Table scan on ') && read > 1000) {
      a.warnings.push(
        `Reads every row of ${table ?? 'the table'} (${fmtInt(read)}${analyzed ? '' : ' estimated'}). An index on the columns in WHERE or the join condition could avoid the full scan.`,
      );
    }

    // A filter that throws most of its input away is often a missing index.
    if (analyzed && op.startsWith('Filter: ') && a.children.length === 1) {
      const input = a.children[0]!.rows * a.children[0]!.loops;
      const kept = a.rows * a.loops;
      const removed = input - kept;
      if (removed > 1000 && removed > kept * 2) {
        a.warnings.push(
          `The filter threw away ${fmtInt(removed)} rows to keep ${fmtInt(kept)}. An index on the filtered column could avoid reading them.`,
        );
      }
    }

    if (/^Sort\b/.test(op) && read > 10_000) {
      a.warnings.push(
        `Sorts ${fmtInt(read)} rows (filesort). An index matching the ORDER BY could return them already in order.`,
      );
    }

    if (a.misestimate !== null && a.misestimate >= 10 && Math.max(a.rows, a.estRows) >= 100) {
      a.warnings.push(
        `MySQL expected ${fmtInt(a.estRows)} rows and got ${fmtInt(a.rows)} (${Math.round(a.misestimate)}× off). ANALYZE TABLE refreshes the statistics; a histogram (ANALYZE TABLE … UPDATE HISTOGRAM) helps on unindexed columns.`,
      );
    }
  }

  const slowest = flat.length > 1 ? flat.reduce((m, a) => (a.self > m.self ? a : m), flat[0]!) : null;
  return {
    root,
    flat,
    analyzed,
    whole,
    slowest: slowest && slowest.share >= 0.05 ? slowest : null,
    warnings: flat.flatMap((node) => node.warnings.map((text) => ({ node, text }))),
  };
}
