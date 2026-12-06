import type { PoolOptions } from 'mysql2/promise';
import type { DatabaseList } from '../shared/types.js';
import { UserError } from './errors.js';
import { createDatabase, type Database } from './database.js';
import { SYSTEM_DATABASES } from './introspect.js';
import { READONLY_MESSAGE } from './rows.js';
import { quoteIdent } from './sql.js';

export interface ManagerConfig {
  /** mysql:// URL. Empty means MYSQL_* environment defaults (or root@localhost). */
  connectionString: string;
  /** Use TLS without verifying the server certificate. */
  ssl: boolean;
  readonly: boolean;
  maxRows: number;
  /** Max databases with open pools at once; the least recently used is closed. */
  maxOpenPools?: number;
}

const truthy = (v: string | null) => v !== null && /^(1|true|yes|on|required|require|verify_ca|verify_identity)$/i.test(v);

/**
 * mysql://user:password@host:port/database?ssl=true (also mariadb://), with
 * MYSQL_HOST, MYSQL_TCP_PORT, MYSQL_USER, MYSQL_PWD and MYSQL_DATABASE as
 * fallbacks for anything the URL leaves out.
 */
export function parseConnection(connectionString: string, sslInsecure: boolean, env = process.env): PoolOptions {
  const opts: PoolOptions = {
    host: env.MYSQL_HOST || 'localhost',
    port: Number(env.MYSQL_TCP_PORT || 3306),
    user: env.MYSQL_USER || env.USER || 'root',
    password: env.MYSQL_PWD || undefined,
    database: env.MYSQL_DATABASE || undefined,
  };
  if (connectionString) {
    let url: URL;
    try {
      url = new URL(connectionString);
    } catch {
      throw new UserError('The connection string must look like mysql://user:password@host:3306/database');
    }
    if (!/^(mysql|mariadb)s?:$/.test(url.protocol))
      throw new UserError(`Unsupported scheme "${url.protocol}": use mysql://user:password@host:3306/database`);
    if (url.hostname) opts.host = decodeURIComponent(url.hostname.replace(/^\[|\]$/g, ''));
    if (url.port) opts.port = Number(url.port);
    if (url.username) opts.user = decodeURIComponent(url.username);
    if (url.password) opts.password = decodeURIComponent(url.password);
    const db = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (db) opts.database = db;
    const socket = url.searchParams.get('socket') ?? url.searchParams.get('socketPath');
    if (socket) opts.socketPath = socket;
    const ssl = url.searchParams.get('ssl') ?? url.searchParams.get('ssl-mode') ?? url.searchParams.get('sslmode');
    if (truthy(ssl) || url.protocol.endsWith('s:'))
      opts.ssl = { rejectUnauthorized: !/^(required|require)$/i.test(ssl ?? '') };
  }
  if (sslInsecure) opts.ssl = { rejectUnauthorized: false };
  return opts;
}

/**
 * Owns one pool per database on the server, created on first use, so the UI
 * can switch databases without restarting mysqldeck.
 */
export class DatabaseManager {
  private readonly base: PoolOptions;
  private readonly pools = new Map<string, Database>();
  private known: Set<string> | null = null;
  private defaultName = '';

  constructor(private readonly config: ManagerConfig) {
    this.base = parseConnection(config.connectionString, config.ssl);
  }

  get readonly(): boolean {
    return this.config.readonly;
  }

  get defaultDatabase(): string {
    return this.defaultName;
  }

  /** Where the connection goes, for messages: user@host:port/db. */
  get target(): string {
    const b = this.base;
    return `${b.user ?? ''}@${b.socketPath ?? `${b.host}:${b.port}`}${b.database ? `/${b.database}` : ''}`;
  }

  /**
   * Connect and fail fast if the server is unreachable. Without a database in
   * the connection string, the first user database (or `mysql`) is the default.
   */
  async connect(): Promise<Database> {
    if (this.base.database) {
      const db = this.open(this.base.database);
      await db.info();
      this.defaultName = this.base.database;
      return db;
    }
    const probe = createDatabase({ client: { ...this.base, database: undefined }, database: '', readonly: true, maxRows: 1 });
    try {
      const dbs = await probe.listDatabases();
      this.defaultName = dbs.find((d) => !d.system)?.name ?? dbs.find((d) => d.name === 'mysql')?.name ?? dbs[0]?.name ?? '';
    } finally {
      await probe.close();
    }
    if (!this.defaultName) throw new UserError('This account cannot see any database');
    const db = this.open(this.defaultName);
    await db.info();
    return db;
  }

  async list(): Promise<DatabaseList> {
    const db = await this.get(this.defaultName);
    const databases = await db.listDatabases();
    this.known = new Set(databases.map((d) => d.name));
    return { default: this.defaultName, databases };
  }

  /** Get the handle for a database, opening its pool if needed. */
  async get(name: string): Promise<Database> {
    const existing = this.pools.get(name);
    if (existing) {
      // Re-insert to mark as most recently used.
      this.pools.delete(name);
      this.pools.set(name, existing);
      return existing;
    }
    // Only open pools for databases that exist, so arbitrary names in URLs can't make us hold connections.
    if (name !== this.defaultName) {
      if (!this.known?.has(name)) await this.list();
      if (!this.known?.has(name)) throw new UserError(`Database "${name}" does not exist or you cannot see it`, 404);
    }
    return this.open(name);
  }

  /* Database administration. Statements run on the default database's pool. */

  private async admin(): Promise<Database> {
    if (this.config.readonly) throw new UserError(READONLY_MESSAGE, 403);
    return this.get(this.defaultName);
  }

  private async release(name: string): Promise<void> {
    const db = this.pools.get(name);
    if (!db) return;
    this.pools.delete(name);
    await db.close().catch(() => {});
  }

  async createDb(name: string, opts: { charset?: string; collation?: string }): Promise<{ ok: true; message: string }> {
    const admin = await this.admin();
    let sql = `CREATE DATABASE ${quoteIdent(name)}`;
    if (opts.charset) sql += ` CHARACTER SET ${opts.charset.replace(/\W/g, '')}`;
    if (opts.collation) sql += ` COLLATE ${opts.collation.replace(/\W/g, '')}`;
    await admin.exec(sql);
    this.known = null;
    return { ok: true, message: `Created database ${name}` };
  }

  async dropDb(name: string): Promise<{ ok: true; message: string }> {
    const admin = await this.admin();
    if (name === this.defaultName)
      throw new UserError(
        `"${name}" is the database mysqldeck connects through, so it can't be dropped from here. Connect mysqldeck to another database first.`,
        409,
      );
    if (SYSTEM_DATABASES.has(name.toLowerCase())) throw new UserError(`${name} is a system database; MySQL needs it.`, 403);
    await this.release(name);
    await admin.exec(`DROP DATABASE ${quoteIdent(name)}`);
    this.known = null;
    return { ok: true, message: `Dropped database ${name}` };
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.pools.values()].map((db) => db.close()));
    this.pools.clear();
  }

  private open(name: string): Database {
    const db = createDatabase({
      client: { ...this.base, database: name },
      database: name,
      readonly: this.config.readonly,
      maxRows: this.config.maxRows,
    });
    this.pools.set(name, db);
    this.evict();
    return db;
  }

  private evict(): void {
    const max = this.config.maxOpenPools ?? 6;
    for (const [name, db] of this.pools) {
      if (this.pools.size <= max) break;
      if (name === this.defaultName) continue;
      this.pools.delete(name);
      void db.close().catch(() => {});
    }
  }
}
