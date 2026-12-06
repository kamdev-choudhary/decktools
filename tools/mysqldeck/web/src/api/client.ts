import type {
  ApiErrorBody,
  Cell,
  DatabaseList,
  DbStats,
  DbInfo,
  DbObjects,
  ExplainResponse,
  ObjectAction,
  ObjectDetail,
  ObjectKind,
  SchemaGraph,
  StatementSort,
  StatementsResponse,
  LoginRequest,
  MutationResponse,
  QueryResponse,
  RowKey,
  RowsRequest,
  RowsResponse,
  SessionInfo,
  TableAction,
  TableMeta,
  TableRef,
} from '@shared/types';
import type { NewTable } from '@shared/create-table';
import type { AlterAction } from '@shared/alter';
import type { Account, DatabasePreset, GrantChange, UserAction, UserDetail, UsersResponse } from '@shared/users';

export interface Catalog {
  schemas: string[];
  types: { name: string; kind: string }[];
  engines: string[];
  collations: string[];
  defaultCollation: string;
}

/**
 * API calls are resolved against the page's own directory, so the UI works
 * whether it's served at "/" or behind a proxy at "/some/prefix/".
 */
export const BASE = location.pathname.endsWith('/') ? location.pathname : `${location.pathname}/`;

export class ApiError extends Error {
  readonly detail?: string;
  readonly hint?: string;
  readonly position?: number;
  readonly code?: string;

  constructor(
    body: ApiErrorBody,
    readonly status: number,
  ) {
    super(body.error);
    this.name = 'ApiError';
    this.detail = body.detail;
    this.hint = body.hint;
    this.position = body.position ? Number(body.position) : undefined;
    this.code = body.code;
  }
}

export const isUnauthorized = (e: unknown) => e instanceof ApiError && e.status === 401;

async function request<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-mysqldeck': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = (await res.json().catch(() => ({ error: `${res.status} ${res.statusText}` }))) as T | ApiErrorBody;
  if (!res.ok) throw new ApiError(data as ApiErrorBody, res.status);
  return data as T;
}

const db = (name: string, path: string) => `db/${encodeURIComponent(name)}/${path}`;

export const api = {
  session: () => request<SessionInfo>('auth/session'),
  login: (body: LoginRequest) => request<SessionInfo>('auth/login', body),
  logout: () => request<SessionInfo>('auth/logout', {}),

  databases: () => request<DatabaseList>('databases'),
  createDatabase: (body: { name: string; charset?: string; collation?: string }) =>
    request<{ ok: true; message: string }>('databases', body),
  dropDatabase: (name: string) =>
    request<{ ok: true; message: string }>('databases/action', { action: 'drop', name }),

  info: (database: string) => request<DbInfo>(db(database, 'info')),
  tables: (database: string) => request<TableRef[]>(db(database, 'tables')),
  meta: (database: string, schema: string, table: string) =>
    request<TableMeta>(db(database, `meta?${new URLSearchParams({ schema, table })}`)),
  rows: (database: string, req: RowsRequest) => request<RowsResponse>(db(database, 'rows'), req),
  insert: (database: string, schema: string, table: string, values: Record<string, Cell>) =>
    request<MutationResponse>(db(database, 'insert'), { schema, table, values }),
  update: (database: string, schema: string, table: string, key: RowKey, values: Record<string, Cell>) =>
    request<MutationResponse>(db(database, 'update'), { schema, table, key, values }),
  remove: (database: string, schema: string, table: string, keys: RowKey[]) =>
    request<MutationResponse>(db(database, 'delete'), { schema, table, keys }),
  query: (database: string, sql: string) => request<QueryResponse>(db(database, 'query'), { sql }),
  stats: (database: string) => request<DbStats>(db(database, 'stats')),
  tableAction: (database: string, schema: string, table: string, action: TableAction) =>
    request<{ ok: true; message: string }>(db(database, 'table-action'), { schema, table, action }),
  createTable: (database: string, spec: NewTable) =>
    request<{ ok: true; message: string }>(db(database, 'create-table'), spec),
  maintenance: (database: string, action: 'analyze' | 'optimize' | 'check', tables: { schema: string; table: string }[]) =>
    request<{ ok: true; message: string; done: number; failed: { table: string; error: string }[] }>(
      db(database, 'maintenance'),
      { action, tables },
    ),
  alter: (database: string, schema: string, table: string, change: AlterAction) =>
    request<{ ok: true; message: string }>(db(database, 'alter'), { schema, table, change }),
  explain: (database: string, sql: string, analyze: boolean) =>
    request<ExplainResponse>(db(database, 'explain'), { sql, analyze }),
  statements: (database: string, sort: StatementSort) =>
    request<StatementsResponse>(db(database, `statements?${new URLSearchParams({ sort })}`)),
  enableStatements: (database: string) => request<{ ok: true; message: string }>(db(database, 'statements/enable'), {}),
  resetStatements: (database: string) => request<{ ok: true; message: string }>(db(database, 'statements/reset'), {}),
  signalSession: (database: string, pid: number, terminate: boolean) =>
    request<{ ok: true; message: string }>(db(database, 'sessions/signal'), { pid, terminate }),
  objects: (database: string) => request<DbObjects>(db(database, 'objects')),
  object: (database: string, kind: ObjectKind, name: string) =>
    request<ObjectDetail>(db(database, `object?${new URLSearchParams({ kind, name })}`)),
  objectAction: (database: string, action: ObjectAction) =>
    request<{ ok: true; message: string; name?: string }>(db(database, 'object-action'), action),
  users: (database: string) => request<UsersResponse>(db(database, 'users')),
  user: (database: string, a: Account) =>
    request<UserDetail>(db(database, `user?${new URLSearchParams({ user: a.user, host: a.host })}`)),
  userAction: (database: string, action: UserAction) =>
    request<{ ok: true; message: string; user?: Account }>(db(database, 'user-action'), action),
  grants: (database: string, account: Account, changes: GrantChange[]) =>
    request<{ ok: true; message: string; statements: string[] }>(db(database, 'grants'), { account, changes }),
  databasePreset: (database: string, account: Account, dbName: string, preset: DatabasePreset) =>
    request<{ ok: true; message: string }>(db(database, 'database-preset'), { account, db: dbName, preset }),
  graph: (database: string) => request<SchemaGraph>(db(database, 'graph')),
  catalog: (database: string) => request<Catalog>(db(database, 'catalog')),
  ddl: (database: string, schema: string, table: string) =>
    request<{ sql: string }>(db(database, `ddl?${new URLSearchParams({ schema, table })}`)),
};
