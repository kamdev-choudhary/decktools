/**
 * Types shared by the API server and the web UI. Keep this file free of
 * runtime imports so both the Node and browser builds can include it.
 *
 * Naming: MySQL has no schemas inside a database (a database *is* a schema),
 * so `schema` in this file is always a MySQL database name. Tables are
 * addressed as schema.table, which is exactly MySQL's `db`.`table`.
 */

/** A cell as returned by the API: MySQL's own text rendering (binary as 0x…), or null. */
export type Cell = string | null;

/** r = base table, v = view. */
export type RelKind = 'r' | 'v';

export const REL_KIND_LABEL: Record<RelKind, string> = {
  r: 'table',
  v: 'view',
};

export interface DbInfo {
  version: string;
  /** "MySQL" or "MariaDB". */
  flavor: string;
  database: string;
  user: string;
  size: string;
  host: string | null;
  port: number | null;
  readonly: boolean;
}

export interface DatabaseSummary {
  name: string;
  size: string;
  /** information_schema, mysql, performance_schema, sys. */
  system: boolean;
}

export interface DatabaseList {
  /** The database named in the connection string (or the first user database). */
  default: string;
  databases: DatabaseSummary[];
}

/** Auth wire contract, shared by every deck. */
export type { SessionInfo } from '@deck/server/types';

export interface LoginRequest {
  username: string;
  password: string;
}

export interface TableRef {
  schema: string;
  name: string;
  kind: RelKind;
}

/** Per-table storage stats for the overview page, from information_schema.tables. */
export interface TableStats {
  schema: string;
  name: string;
  kind: RelKind;
  /** InnoDB's estimate (exact for MyISAM). */
  rows: number;
  tableBytes: number;
  indexBytes: number;
  totalBytes: number;
  /** Allocated but unused space; OPTIMIZE TABLE reclaims it. */
  freeBytes: number;
  indexCount: number;
  engine: string | null;
  collation: string | null;
  autoIncrement: number | null;
  /** Last time the data changed (InnoDB: since restart), ISO. */
  updatedAt: string | null;
  /** Rows read through each access path since restart (performance_schema), or null. */
  fullScans: number | null;
  indexReads: number | null;
}

export interface DbStats {
  sizeBytes: number;
  uptimeSeconds: number;
  serverVersion: string;
  charset: string;
  collation: string;
  connections: { total: number; active: number; idle: number; idleInTransaction: number; max: number };
  /** InnoDB buffer pool hit ratio (server-wide), 0..1; null before any reads. */
  cacheHitRatio: number | null;
  /** Server-wide since start. */
  transactions: { commits: number; rollbacks: number };
  rowsTotal: { inserted: number; updated: number; deleted: number; read: number };
  queries: number;
  slowQueries: number;
  deadlocks: number | null;
  tempDiskTables: number;
  tempTables: number;
  /** Tables in this database whose engine is not InnoDB. */
  tables: TableStats[];
}

/** A connection on the server right now, from the process list. */
export interface LiveActivity {
  pid: number;
  user: string | null;
  /** Database the connection is using. */
  db: string | null;
  client: string | null;
  /** active, idle or idle in transaction. */
  state: string;
  /** The thread's command (Query, Sleep, Binlog Dump…). */
  command: string;
  /** What it is doing, e.g. "Sending data", "Waiting for table metadata lock". */
  waitEvent: string | null;
  /** Seconds in the current state. */
  durationSeconds: number | null;
  query: string;
}

/** One sample pushed over the live WebSocket, every few seconds. */
export interface LiveSample {
  type: 'sample';
  /** Epoch milliseconds. */
  t: number;
  connections: { total: number; active: number; idle: number; idleInTransaction: number; max: number };
  /** Rates over the interval since the previous sample (0 for the first). Server-wide. */
  queriesPerSec: number;
  commitsPerSec: number;
  rollbacksPerSec: number;
  rowsReadPerSec: number;
  rowsWrittenPerSec: number;
  /** Buffer pool hit ratio over the interval; null when there were no reads. */
  cacheHitRatio: number | null;
  /** Connections using this database, other than mysqldeck's own. */
  activity: LiveActivity[];
}

export type LiveMessage = LiveSample | { type: 'error'; error: string };

export interface Column {
  name: string;
  /** Full type as MySQL shows it, e.g. "varchar(255)", "int unsigned", "enum('a','b')". */
  type: string;
  /** Base type name, e.g. "varchar", "int", "json", "datetime", "enum". */
  typeName: string;
  /**
   * Coarse category: N numeric, S string, D date/time, E enum, T set,
   * J json, B binary, G spatial, X other.
   */
  category: string;
  /** Allowed values for ENUM and SET columns, in their declared order. */
  enumValues: string[] | null;
  nullable: boolean;
  /** The default as a SQL expression ready to use in a statement, or null for none. */
  default: string | null;
  /** AUTO_INCREMENT. */
  identity: boolean;
  generated: boolean;
  /** GENERATED ALWAYS AS (…) expression, for generated columns. */
  generation: string | null;
  /** The EXTRA column: auto_increment, on update CURRENT_TIMESTAMP, VIRTUAL GENERATED, INVISIBLE… */
  extra: string;
  charset: string | null;
  collation: string | null;
  comment: string | null;
}

export interface Index {
  name: string;
  /** A CREATE INDEX statement equivalent to it. */
  definition: string;
  unique: boolean;
  primary: boolean;
  /** BTREE, HASH, FULLTEXT or SPATIAL. */
  method: string;
  columns: string[];
}

export interface Constraint {
  name: string;
  /** p primary key, u unique, f foreign key, c check */
  type: string;
  definition: string;
}

/** An outgoing foreign key: these columns reference refColumns of another table. */
export interface ForeignKey {
  name: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
  onDelete: string;
  onUpdate: string;
}

/** An incoming foreign key: another table's columns reference this table. */
export interface IncomingReference {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  refColumns: string[];
}

/**
 * How a row is identified for edits: its primary key, a unique key whose
 * columns are all NOT NULL (what MySQL itself would promote), or not at all.
 */
export type KeyMode = 'pk' | 'unique' | null;

export interface TableMeta {
  schema: string;
  table: string;
  kind: RelKind;
  /** information_schema.tables.table_rows: an estimate for InnoDB. */
  estimate: number;
  size: string;
  engine: string | null;
  collation: string | null;
  comment: string | null;
  columns: Column[];
  primaryKey: string[];
  keyMode: KeyMode;
  /** The columns that address a row: the primary key, or the chosen unique key. */
  keyColumns: string[];
  editable: boolean;
  indexes: Index[];
  constraints: Constraint[];
  foreignKeys: ForeignKey[];
  referencedBy: IncomingReference[];
}

export const FILTER_OPS = [
  '=',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'contains',
  'not contains',
  'starts with',
  'ends with',
  'in',
  'not in',
  'like',
  'not like',
  'regexp',
  'is null',
  'is not null',
] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export interface Filter {
  col: string;
  op: FilterOp;
  val?: string;
}

export type SortDir = 'asc' | 'desc';

/** Whole-table operations from the table menu. */
export type TableAction =
  | { action: 'truncate'; ignoreForeignKeys: boolean }
  | { action: 'drop'; ignoreForeignKeys: boolean }
  | { action: 'rename'; newName: string }
  | { action: 'duplicate'; newName: string; withData: boolean }
  | { action: 'optimize' }
  | { action: 'analyze' }
  | { action: 'check' }
  | { action: 'resetAutoIncrement'; value: number };

/** How multiple filter conditions combine: every one must match, or any one. */
export type FilterMatch = 'and' | 'or';

/** Operators whose value is a comma-separated list. */
export const LIST_OPS: readonly FilterOp[] = ['in', 'not in'];
/** Operators that take no value. */
export const UNARY_OPS: readonly FilterOp[] = ['is null', 'is not null'];

export interface RowsRequest {
  schema: string;
  table: string;
  limit: number;
  offset: number;
  sort?: string;
  dir?: SortDir;
  filters?: Filter[];
  match?: FilterMatch;
}

export interface RowsResponse {
  fields: string[];
  rows: Cell[][];
  total: number;
  totalExact: boolean;
  limit: number;
  offset: number;
}

/** Identifies one row: its key column values. */
export type RowKey = Record<string, Cell>;

export interface InsertRequest {
  schema: string;
  table: string;
  values: Record<string, Cell>;
}

export interface UpdateRequest {
  schema: string;
  table: string;
  key: RowKey;
  values: Record<string, Cell>;
}

export interface DeleteRequest {
  schema: string;
  table: string;
  keys: RowKey[];
}

export interface MutationResponse {
  rowCount: number;
}

export interface QueryResult {
  command: string;
  rowCount: number | null;
  fields: string[];
  rows: Cell[][];
  truncated: boolean;
  /** Warnings MySQL raised for this statement (SHOW WARNINGS), if any. */
  warnings?: string[];
}

export interface QueryResponse {
  ms: number;
  results: QueryResult[];
}

export interface ApiErrorBody {
  error: string;
  detail?: string;
  hint?: string;
  /** 1-based character offset into the submitted SQL. */
  position?: string;
  /** MySQL error code, e.g. ER_DUP_ENTRY, and its number. */
  code?: string;
}

/* Query performance */

/** One node of an EXPLAIN FORMAT=TREE / EXPLAIN ANALYZE plan. */
export interface PlanNode {
  /** The iterator, e.g. "Table scan on orders", "Nested loop inner join". */
  operation: string;
  /** Estimated cost and rows, when MySQL printed them. */
  cost?: number;
  rows?: number;
  /** EXPLAIN ANALYZE: ms to the first and last row, per loop. */
  actualFirstMs?: number;
  actualLastMs?: number;
  actualRows?: number;
  loops?: number;
  /** "never executed" under EXPLAIN ANALYZE. */
  neverExecuted?: boolean;
  children: PlanNode[];
}

export interface ExplainResponse {
  plan: PlanNode;
  /** MySQL's own text rendering, for copying. */
  text: string;
  analyzed: boolean;
  ms: number;
}

export type StatementSort = 'total' | 'mean' | 'calls' | 'rows';

export interface StatementStat {
  id: string;
  query: string;
  calls: number;
  totalMs: number;
  meanMs: number;
  /** Rows sent to the client. */
  rows: number;
  /** Rows examined, summed over all calls. */
  rowsExamined: number;
  /** Calls that didn't use an index. */
  noIndexCalls: number;
  tempDiskTables: number;
  /** Example statement with real values (performance_schema QUERY_SAMPLE_TEXT), if recorded. */
  sample: string | null;
}

export interface StatementsResponse {
  /** off: performance_schema disabled at startup; disabled: the statements_digest consumer is off. */
  status: 'ok' | 'disabled' | 'off' | 'unavailable';
  statements: StatementStat[];
  totalMs: number;
}

/* ER diagram */

export interface GraphColumn {
  name: string;
  type: string;
  nullable: boolean;
  /** Position in the primary key (1-based), or 0. */
  pk: number;
}

export interface GraphTable {
  schema: string;
  name: string;
  kind: RelKind;
  columns: GraphColumn[];
  /** Row estimate, -1 when unknown. */
  rows: number;
  comment: string | null;
}

export interface GraphForeignKey {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
  onDelete: string;
}

export interface SchemaGraph {
  tables: GraphTable[];
  foreignKeys: GraphForeignKey[];
}

/* Routines, triggers, events */

export type ObjectKind = 'function' | 'procedure' | 'trigger' | 'event';

export const OBJECT_KINDS: readonly ObjectKind[] = ['function', 'procedure', 'trigger', 'event'];

export interface RoutineRef {
  name: string;
  /** Parameter list, e.g. "IN id INT, OUT total DECIMAL(10,2)". */
  params: string;
  returns: string | null;
  deterministic: boolean;
}
export interface TriggerRef {
  name: string;
  table: string;
  /** e.g. "BEFORE INSERT". */
  timing: string;
}
export interface EventRef {
  name: string;
  enabled: boolean;
  /** e.g. "every 1 DAY" or "at 2026-01-01 00:00:00". */
  schedule: string;
}
export interface DbObjects {
  functions: RoutineRef[];
  procedures: RoutineRef[];
  triggers: TriggerRef[];
  events: EventRef[];
  /** @@event_scheduler: events only run when this is ON. */
  eventScheduler: string;
}

/** Everything the object page shows: a definition plus labelled properties. */
export interface ObjectDetail {
  kind: ObjectKind;
  name: string;
  schema: string;
  /** Display title, e.g. "calc_total(id INT)". */
  title: string;
  /** SHOW CREATE … output. */
  definition: string;
  /** Whether `definition` can be edited and saved (drop and recreate). */
  editable: boolean;
  properties: [string, string][];
  /** Events: on or off. */
  enabled?: boolean;
}

export type ObjectAction =
  | { kind: ObjectKind; name: string; action: 'replace'; sql: string }
  | { kind: ObjectKind; name: string; action: 'drop' }
  | { kind: 'event'; name: string; action: 'enable' | 'disable' };
