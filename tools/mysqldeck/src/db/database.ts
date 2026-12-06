import type { Readable } from 'node:stream';
import type { Cell, ObjectAction, ObjectKind, RowKey, RowsRequest, StatementSort } from '../shared/types.js';
import type { AlterAction } from '../shared/alter.js';
import type { NewTable } from '../shared/create-table.js';
import type { Account, DatabasePreset, GrantChange, UserAction } from '../shared/users.js';
import { createPools, exec, type DbConfig, type DbContext } from './client.js';
import { alterTable, createTable, getCatalog } from './create-table.js';
import { dumpSql, type DumpOptions } from './dump.js';
import { getSchemaGraph } from './graph.js';
import { getInfo, getTableMeta, listDatabases, listTables } from './introspect.js';
import { createLiveSampler } from './live.js';
import { getObject, listObjects, runObjectAction } from './objects.js';
import { enableStatements, explainQuery, listStatements, resetStatements, signalSession } from './perf.js';
import { runQuery } from './query.js';
import { restoreScript, type RestoreOptions } from './restore.js';
import { deleteRows, insertRow, selectRows, updateRow } from './rows.js';
import { getStats } from './stats.js';
import {
  relationDdl,
  runMaintenance,
  runTableAction,
  type MaintenanceAction,
  type TableAction,
} from './table-actions.js';
import { exportRows, importRows, type ExportRequest, type ImportRequest } from './transfer.js';
import { applyDatabasePreset, applyGrants, getUser, listUsers, runUserAction } from './users.js';

/** Operations against one database, backed by its own pools. */
export function createDatabase(config: DbConfig & { database: string }) {
  const pools = createPools(config);
  const ctx: DbContext = {
    pool: pools.pool,
    scriptPool: pools.scriptPool,
    database: config.database,
    readonly: config.readonly,
    maxRows: config.maxRows,
  };

  return {
    name: config.database,
    readonly: config.readonly,
    info: () => getInfo(ctx),
    stats: () => getStats(ctx),
    /** A sampler that reports per-second rates since its previous call. */
    liveSampler: () => createLiveSampler(ctx),
    /** Stream all matching rows, serialized (async iterator of text chunks). */
    exportRows: (req: ExportRequest, signal?: AbortSignal) => exportRows(ctx, req, signal),
    /** Insert an uploaded CSV/TSV/NDJSON stream into a table. */
    importRows: (req: ImportRequest, body: Readable) => importRows(ctx, req, body),
    /** mysqldump-style SQL for some or all tables (async iterator of chunks). */
    dumpSql: (opts: DumpOptions) => dumpSql(ctx, opts),
    /** Run an uploaded SQL dump. */
    restore: (body: Readable, opts: RestoreOptions) => restoreScript(ctx, body, opts),
    /** Truncate / drop / rename / duplicate / optimize / analyze / check / reset auto-increment. */
    tableAction: (schema: string, table: string, action: TableAction) => runTableAction(ctx, schema, table, action),
    ddl: (schema: string, table: string) => relationDdl(ctx, schema, table),
    maintenance: (action: MaintenanceAction, tables: { schema: string; table: string }[]) =>
      runMaintenance(ctx, action, tables),
    createTable: (spec: NewTable) => createTable(ctx, spec),
    catalog: () => getCatalog(ctx),
    /** Tables, columns and foreign keys for the ER diagram. */
    graph: () => getSchemaGraph(ctx),
    /** Accounts are server-wide. */
    users: () => listUsers(ctx),
    user: (a: Account) => getUser(ctx, a),
    userAction: (a: UserAction) => runUserAction(ctx, a),
    grants: (a: Account, changes: GrantChange[]) => applyGrants(ctx, a, changes),
    databasePreset: (a: Account, db: string, preset: DatabasePreset) => applyDatabasePreset(ctx, a, db, preset),
    objects: () => listObjects(ctx),
    object: (kind: ObjectKind, name: string) => getObject(ctx, kind, name),
    objectAction: (a: ObjectAction) => runObjectAction(ctx, a),
    explain: (sql: string, analyze: boolean) => explainQuery(ctx, sql, analyze),
    statements: (sort: StatementSort, limit: number) => listStatements(ctx, sort, limit),
    enableStatements: () => enableStatements(ctx),
    resetStatements: () => resetStatements(ctx),
    signalSession: (pid: number, terminate: boolean) => signalSession(ctx, pid, terminate),
    alter: (schema: string, table: string, a: AlterAction) => alterTable(ctx, schema, table, a),
    listDatabases: () => listDatabases(ctx),
    tables: () => listTables(ctx),
    meta: (schema: string, table: string) => getTableMeta(ctx, schema, table),
    rows: (req: RowsRequest) => selectRows(ctx, req),
    insert: (schema: string, table: string, values: Record<string, Cell>) => insertRow(ctx, schema, table, values),
    update: (schema: string, table: string, key: RowKey, values: Record<string, Cell>) =>
      updateRow(ctx, schema, table, key, values),
    remove: (schema: string, table: string, keys: RowKey[]) => deleteRows(ctx, schema, table, keys),
    query: (sql: string) => runQuery(ctx, sql),
    /** Run one trusted, server-built statement (CREATE DATABASE etc). */
    exec: async (sql: string): Promise<void> => {
      await exec(ctx.pool, sql);
    },
    close: () => pools.close(),
  };
}

export type Database = ReturnType<typeof createDatabase>;
