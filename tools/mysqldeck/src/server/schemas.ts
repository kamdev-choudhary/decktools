import { z } from 'zod';
import { FILTER_OPS, OBJECT_KINDS } from '../shared/types.js';
import { EXPORT_FORMATS, IMPORT_FORMATS } from '../shared/export.js';
import { UserError } from '../db/errors.js';
import { FK_ACTIONS } from '../shared/create-table.js';
import { INDEX_METHODS } from '../shared/alter.js';
import type { UserAction } from '../shared/users.js';

const ident = z.string().min(1).max(256);
const cell = z.string().nullable();
const cellRecord = z.record(z.string(), cell);

const tableRef = z.object({ schema: ident, table: ident });

export const metaQuery = tableRef;

export const rowsBody = tableRef.extend({
  limit: z.number().int().min(1).max(100_000).default(100),
  offset: z.number().int().min(0).default(0),
  sort: ident.optional(),
  dir: z.enum(['asc', 'desc']).optional(),
  filters: z
    .array(z.object({ col: ident, op: z.enum(FILTER_OPS), val: z.string().optional() }))
    .max(50)
    .default([]),
  match: z.enum(['and', 'or']).default('and'),
});

/** A JSON-encoded value inside a query-string parameter. */
const jsonParam = <T extends z.ZodType>(inner: T, fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((s, ctx) => {
      try {
        return JSON.parse(s) as unknown;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'must be JSON' });
        return z.NEVER;
      }
    })
    .pipe(inner);

const flag = z
  .enum(['0', '1'])
  .default('0')
  .transform((v) => v === '1');

const flagOn = z
  .enum(['0', '1'])
  .default('1')
  .transform((v) => v === '1');

/** GET /export: everything is in the query string so a plain download link works. */
export const exportQuery = tableRef.extend({
  format: z.enum(EXPORT_FORMATS),
  filters: jsonParam(rowsBody.shape.filters, '[]'),
  match: z.enum(['and', 'or']).default('and'),
  sort: ident.optional(),
  dir: z.enum(['asc', 'desc']).optional(),
});

/** GET /dump: database export as one .sql file or a ZIP of per-table files. */
export const dumpQuery = z.object({
  tables: jsonParam(z.array(z.object({ schema: ident, table: ident })).max(10_000), '[]'),
  structure: flag,
  data: flag,
  gzip: flag,
  format: z.enum(['sql', 'zip']).default('sql'),
  dataFormat: z.enum(EXPORT_FORMATS).default('csv'),
});

/** POST /table-action */
export const tableActionBody = z.object({
  schema: ident,
  table: ident,
  action: z.discriminatedUnion('action', [
    z.object({ action: z.literal('truncate'), ignoreForeignKeys: z.boolean().default(false) }),
    z.object({ action: z.literal('drop'), ignoreForeignKeys: z.boolean().default(false) }),
    z.object({ action: z.literal('rename'), newName: z.string().min(1).max(64) }),
    z.object({ action: z.literal('duplicate'), newName: z.string().min(1).max(64), withData: z.boolean().default(false) }),
    z.object({ action: z.literal('optimize') }),
    z.object({ action: z.literal('analyze') }),
    z.object({ action: z.literal('check') }),
    z.object({ action: z.literal('resetAutoIncrement'), value: z.number().int().min(1) }),
  ]),
});

const fkAction = z.enum(FK_ACTIONS);

export const explainBody = z.object({ sql: z.string().min(1).max(1_000_000), analyze: z.boolean().default(false) });

export const statementsQuery = z.object({
  sort: z.enum(['total', 'mean', 'calls', 'rows']).default('total'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const signalBody = z.object({ pid: z.number().int().positive(), terminate: z.boolean().default(false) });

const objectName = z.string().min(1).max(64);

export const objectQuery = z.object({ kind: z.enum(OBJECT_KINDS), name: objectName });

export const objectActionBody = z.union([
  z.object({ kind: z.enum(OBJECT_KINDS), name: objectName, action: z.literal('replace'), sql: z.string().min(1).max(1_000_000) }),
  z.object({ kind: z.enum(OBJECT_KINDS), name: objectName, action: z.literal('drop') }),
  z.object({ kind: z.literal('event'), name: objectName, action: z.enum(['enable', 'disable']) }),
]);

/** POST /maintenance: ANALYZE / OPTIMIZE / CHECK many tables. */
export const maintenanceBody = z.object({
  action: z.enum(['analyze', 'optimize', 'check']),
  tables: z.array(tableRef).min(1).max(10_000),
});

const newColumn = z.object({
  name: z.string().min(1).max(64),
  type: z.string().min(1).max(4096),
  nullable: z.boolean().default(true),
  primaryKey: z.boolean().default(false),
  unique: z.boolean().default(false),
  identity: z.boolean().default(false),
  default: z.string().max(10_000).default(''),
  references: z
    .object({
      schema: ident,
      table: ident,
      column: ident,
      onDelete: fkAction.default('NO ACTION'),
      onUpdate: fkAction.default('NO ACTION'),
    })
    .nullable()
    .default(null),
  comment: z.string().max(1024).default(''),
});

/** POST /create-table */
export const createTableBody = z.object({
  schema: ident,
  name: z.string().min(1).max(64),
  comment: z.string().max(2048).default(''),
  engine: z.string().max(64).default('InnoDB'),
  collation: z.string().max(64).default(''),
  columns: z.array(newColumn).min(1).max(4096),
});

/** POST /alter: one Structure-tab change. */
export const alterBody = tableRef.extend({
  change: z.discriminatedUnion('action', [
    z.object({ action: z.literal('addColumn'), column: newColumn }),
    z.object({
      action: z.literal('alterColumn'),
      column: ident,
      newName: z.string().max(64).optional(),
      type: z.string().min(1).max(4096).optional(),
      nullable: z.boolean().optional(),
      default: z.string().max(10_000).nullable().optional(),
      comment: z.string().max(1024).nullable().optional(),
    }),
    z.object({ action: z.literal('dropColumn'), column: ident }),
    z.object({
      action: z.literal('createIndex'),
      name: z.string().max(64).default(''),
      columns: z
        .array(
          z.object({ name: ident, desc: z.boolean().default(false), length: z.number().int().min(1).max(3072).nullable().optional() }),
        )
        .min(1)
        .max(16),
      unique: z.boolean().default(false),
      method: z.enum(INDEX_METHODS).default('btree'),
      online: z.boolean().default(false),
    }),
    z.object({ action: z.literal('dropIndex'), name: ident }),
    z.object({ action: z.literal('dropConstraint'), name: ident, type: z.enum(['p', 'u', 'f', 'c']) }),
  ]),
});

const dbName = z.string().min(1).max(64);

/** POST /databases */
export const createDatabaseBody = z.object({
  name: dbName,
  charset: z.string().max(64).optional(),
  collation: z.string().max(64).optional(),
});

/** POST /databases/action */
export const databaseActionBody = z.object({ action: z.literal('drop'), name: dbName });

/** POST /restore: run an uploaded dump. */
export const restoreQuery = z.object({
  gzip: flag,
  single: flag,
  skipOwnership: flagOn,
});

/** POST /import: options in the query string, the raw file is the body. */
export const importQuery = tableRef.extend({
  format: z.enum(IMPORT_FORMATS),
  columns: jsonParam(z.array(ident).min(1).max(4096), '[]'),
  keys: jsonParam(z.array(z.string().max(1024)).max(4096), '[]'),
  header: flag,
  delimiter: z.string().min(1).max(1).default(','),
  gzip: flag,
  truncate: flag,
});

export const insertBody = tableRef.extend({ values: cellRecord });

export const updateBody = tableRef.extend({ key: cellRecord, values: cellRecord });

export const deleteBody = tableRef.extend({ keys: z.array(cellRecord).min(1).max(10_000) });

export const queryBody = z.object({ sql: z.string().min(1).max(5_000_000) });

/* Users */

const userName = z.string().min(1).max(32);
const hostName = z.string().min(1).max(255);
const account = z.object({ user: userName, host: hostName });

export const userQuery = account;

/** POST /user-action */
export const userActionBody: z.ZodType<UserAction> = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('create'),
    user: userName,
    host: hostName,
    password: z.string().max(1024).default(''),
    plugin: z.string().max(64).default(''),
    role: z.boolean().default(false),
    roles: z.array(account).max(100).default([]),
  }),
  z.object({
    action: z.literal('update'),
    user: userName,
    host: hostName,
    newUser: userName.optional(),
    newHost: hostName.optional(),
    password: z.string().max(1024).optional(),
    locked: z.boolean().optional(),
    expirePassword: z.boolean().optional(),
    maxUserConnections: z.number().int().min(0).max(4_294_967_295).optional(),
  }),
  z.object({ action: z.literal('drop'), user: userName, host: hostName }),
  z.object({ action: z.literal('membership'), user: userName, host: hostName, role: account, grant: z.boolean() }),
]) as z.ZodType<UserAction>;

/** POST /grants */
export const grantsBody = z.object({
  account,
  changes: z
    .array(
      z.object({
        level: z.enum(['global', 'database', 'table']),
        db: ident.optional(),
        table: ident.optional(),
        privilege: z.string().regex(/^[A-Z][A-Z_ ]*$/),
        grant: z.boolean(),
      }),
    )
    .min(1)
    .max(20_000),
});

/** POST /database-preset */
export const databasePresetBody = z.object({
  account,
  db: dbName,
  preset: z.enum(['read', 'write', 'all', 'none']),
});

/** Validate input, turning schema failures into a 400 the UI can display. */
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new UserError(`Invalid request: ${z.prettifyError(result.error)}`);
  return result.data;
}
