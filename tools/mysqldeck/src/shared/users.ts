/**
 * MySQL accounts, roles and privileges: types and SQL builders shared by the
 * server and the UI (so the UI can preview exactly what will run).
 */

const quoteIdent = (name: string): string => `\`${name.replace(/`/g, '``')}\``;
const quoteString = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;

export interface Account {
  user: string;
  host: string;
}

/** 'user'@'host' as it appears in GRANT, CREATE USER and friends. */
export const accountSql = (a: Account): string => `${quoteString(a.user)}@${quoteString(a.host)}`;
/** user@host for display. */
export const accountLabel = (a: Account): string => `${a.user}@${a.host}`;
export const sameAccount = (a: Account, b: Account) => a.user === b.user && a.host === b.host;

/** Accounts MySQL creates for itself; they are locked and shouldn't be touched. */
export const isSystemAccount = (a: Account) =>
  a.host === 'localhost' && ['mysql.sys', 'mysql.session', 'mysql.infoschema'].includes(a.user);

export type GrantLevel = 'global' | 'database' | 'table';

/** Static privileges that make sense at each level, in the order MySQL lists them. */
export const PRIVILEGES: Record<GrantLevel, string[]> = {
  global: [
    'SELECT',
    'INSERT',
    'UPDATE',
    'DELETE',
    'CREATE',
    'DROP',
    'RELOAD',
    'SHUTDOWN',
    'PROCESS',
    'FILE',
    'REFERENCES',
    'INDEX',
    'ALTER',
    'SHOW DATABASES',
    'SUPER',
    'CREATE TEMPORARY TABLES',
    'LOCK TABLES',
    'EXECUTE',
    'REPLICATION SLAVE',
    'REPLICATION CLIENT',
    'CREATE VIEW',
    'SHOW VIEW',
    'CREATE ROUTINE',
    'ALTER ROUTINE',
    'CREATE USER',
    'EVENT',
    'TRIGGER',
    'CREATE TABLESPACE',
    'CREATE ROLE',
    'DROP ROLE',
  ],
  database: [
    'SELECT',
    'INSERT',
    'UPDATE',
    'DELETE',
    'CREATE',
    'DROP',
    'REFERENCES',
    'INDEX',
    'ALTER',
    'CREATE TEMPORARY TABLES',
    'LOCK TABLES',
    'EXECUTE',
    'CREATE VIEW',
    'SHOW VIEW',
    'CREATE ROUTINE',
    'ALTER ROUTINE',
    'EVENT',
    'TRIGGER',
  ],
  table: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'REFERENCES', 'INDEX', 'ALTER', 'SHOW VIEW', 'TRIGGER'],
};

export const PRIVILEGE_HINT: Record<string, string> = {
  SELECT: 'Read rows',
  INSERT: 'Add rows',
  UPDATE: 'Change rows',
  DELETE: 'Remove rows',
  CREATE: 'Create tables (and databases, at the global level)',
  DROP: 'Drop tables, views and databases',
  REFERENCES: 'Create foreign keys pointing here',
  INDEX: 'Create and drop indexes',
  ALTER: 'Change table structure',
  'CREATE TEMPORARY TABLES': 'Use CREATE TEMPORARY TABLE',
  'LOCK TABLES': 'Use LOCK TABLES (on tables it can SELECT)',
  EXECUTE: 'Call stored procedures and functions',
  'CREATE VIEW': 'Create views',
  'SHOW VIEW': 'See view definitions',
  'CREATE ROUTINE': 'Create procedures and functions',
  'ALTER ROUTINE': 'Change and drop procedures and functions',
  EVENT: 'Create and change scheduled events',
  TRIGGER: 'Create and drop triggers',
  RELOAD: 'FLUSH and related commands',
  SHUTDOWN: 'Shut the server down',
  PROCESS: 'See every connection and what it is running',
  FILE: 'Read and write files on the server host',
  'SHOW DATABASES': 'See every database name',
  SUPER: 'Bypass many limits and checks (deprecated in favour of dynamic privileges)',
  'REPLICATION SLAVE': 'Act as a replica',
  'REPLICATION CLIENT': 'Ask where primaries and replicas are',
  'CREATE USER': 'Create, change, rename and drop accounts',
  'CREATE TABLESPACE': 'Manage tablespaces',
  'CREATE ROLE': 'Create roles',
  'DROP ROLE': 'Drop roles',
};

export const AUTH_PLUGINS = ['caching_sha2_password', 'mysql_native_password', 'sha256_password'] as const;

export interface UserSummary extends Account {
  isRole: boolean;
  isSystem: boolean;
  locked: boolean;
  passwordExpired: boolean;
  hasPassword: boolean;
  plugin: string;
  /** Has SUPER or every privilege on *.*. */
  superuser: boolean;
  /** Roles granted to this account. */
  memberOf: Account[];
  maxUserConnections: number;
  passwordLastChanged: string | null;
}

export interface UsersResponse {
  /** limited: no read access to the mysql schema, so only your own account is shown. */
  status: 'ok' | 'limited';
  current: Account;
  /** Whether you can create and change accounts (CREATE USER privilege). */
  canManage: boolean;
  users: UserSummary[];
}

export interface PrivilegeGrant {
  level: GrantLevel;
  /** Database for database/table level (unescaped). */
  db: string | null;
  table: string | null;
  /** Object type for routine grants: FUNCTION or PROCEDURE. */
  routine: string | null;
  privileges: string[];
  /** Column-level privileges, e.g. "SELECT (`email`)". */
  columns: string[];
  grantOption: boolean;
}

export interface RoleGrant extends Account {
  admin: boolean;
}

export interface UserDetail {
  summary: UserSummary;
  /** SHOW GRANTS FOR output, verbatim. */
  grants: string[];
  privileges: PrivilegeGrant[];
  roles: RoleGrant[];
  /** Accounts this role is granted to (for roles). */
  members: Account[];
}

export interface GrantChange {
  level: GrantLevel;
  db?: string;
  table?: string;
  privilege: string;
  grant: boolean;
}

export type DatabasePreset = 'read' | 'write' | 'all' | 'none';

export const DATABASE_PRESETS: { value: DatabasePreset; label: string; hint: string; privileges: string[] }[] = [
  { value: 'read', label: 'Read only', hint: 'SELECT, SHOW VIEW, EXECUTE', privileges: ['SELECT', 'SHOW VIEW', 'EXECUTE'] },
  {
    value: 'write',
    label: 'Read and write',
    hint: 'Read, plus INSERT, UPDATE, DELETE, temporary tables and LOCK TABLES',
    privileges: ['SELECT', 'SHOW VIEW', 'EXECUTE', 'INSERT', 'UPDATE', 'DELETE', 'CREATE TEMPORARY TABLES', 'LOCK TABLES'],
  },
  { value: 'all', label: 'Full control', hint: 'ALL PRIVILEGES: data and structure', privileges: ['ALL PRIVILEGES'] },
  { value: 'none', label: 'No access', hint: 'Revoke everything on this database', privileges: [] },
];

export type UserAction =
  | {
      action: 'create';
      user: string;
      host: string;
      password: string;
      plugin: string;
      /** Create a role (CREATE ROLE) instead of a login account. */
      role: boolean;
      roles: Account[];
    }
  | {
      action: 'update';
      user: string;
      host: string;
      newUser?: string;
      newHost?: string;
      /** A new password; omit to keep the current one. */
      password?: string;
      locked?: boolean;
      expirePassword?: boolean;
      maxUserConnections?: number;
    }
  | { action: 'drop'; user: string; host: string }
  | { action: 'membership'; user: string; host: string; role: Account; grant: boolean };

export function validateAccount(a: Account): string | null {
  if (!a.user.trim()) return 'Enter a user name.';
  if (a.user.length > 32) return 'User names can be at most 32 characters.';
  if (a.host.length > 255) return 'Hosts can be at most 255 characters.';
  if (!a.host.trim()) return "Enter a host, or % for any host.";
  return null;
}

/** Database names in GRANT treat _ and % as wildcards; escape them to mean only this database. */
export const grantDbSql = (db: string) => quoteIdent(db.replace(/([_%])/g, '\\$1'));
export const unescapeGrantDb = (db: string) => db.replace(/\\([_%])/g, '$1');

export function grantTarget(level: GrantLevel, db?: string | null, table?: string | null): string {
  if (level === 'global') return '*.*';
  if (level === 'database') return `${grantDbSql(db ?? '')}.*`;
  return `${quoteIdent(db ?? '')}.${quoteIdent(table ?? '')}`;
}

const PRIVILEGE_RE = /^[A-Z][A-Z_ ]*$/;

/** GRANT/REVOKE statements for a set of changes, grouped by object and direction. */
export function grantChangesSql(account: Account, changes: GrantChange[]): string[] {
  const groups = new Map<string, { target: string; grant: boolean; privileges: string[] }>();
  for (const c of changes) {
    if (!PRIVILEGE_RE.test(c.privilege)) throw new Error(`Unknown privilege "${c.privilege}"`);
    const target = grantTarget(c.level, c.db, c.table);
    const key = `${c.grant ? 'G' : 'R'} ${target}`;
    const g = groups.get(key) ?? groups.set(key, { target, grant: c.grant, privileges: [] }).get(key)!;
    if (!g.privileges.includes(c.privilege)) g.privileges.push(c.privilege);
  }
  return [...groups.values()].map((g) =>
    g.grant
      ? `GRANT ${g.privileges.join(', ')} ON ${g.target} TO ${accountSql(account)};`
      : `REVOKE ${g.privileges.join(', ')} ON ${g.target} FROM ${accountSql(account)};`,
  );
}

/**
 * Set exactly the preset's privileges on one database. The two REVOKEs come
 * first and fail harmlessly (error 1141) when there was nothing to revoke.
 */
export function databasePresetSql(account: Account, db: string, preset: DatabasePreset): string[] {
  const target = `${grantDbSql(db)}.*`;
  const p = DATABASE_PRESETS.find((x) => x.value === preset)!;
  const out = [
    `REVOKE ALL PRIVILEGES ON ${target} FROM ${accountSql(account)};`,
    `REVOKE GRANT OPTION ON ${target} FROM ${accountSql(account)};`,
  ];
  if (p.privileges.length) out.push(`GRANT ${p.privileges.join(', ')} ON ${target} TO ${accountSql(account)};`);
  return out;
}

/** Statements for a user action; the password goes in as a placeholder (`?`), never in the text. */
export function userActionSql(a: UserAction): { sql: string; password?: boolean }[] {
  const acct = { user: a.user, host: a.host };
  switch (a.action) {
    case 'create': {
      if (a.role) {
        const out: { sql: string; password?: boolean }[] = [{ sql: `CREATE ROLE ${accountSql(acct)};` }];
        return out;
      }
      const auth = a.password
        ? ` IDENTIFIED${a.plugin ? ` WITH ${a.plugin.replace(/\W/g, '')}` : ''} BY ?`
        : a.plugin
          ? ` IDENTIFIED WITH ${a.plugin.replace(/\W/g, '')}`
          : '';
      const out: { sql: string; password?: boolean }[] = [
        { sql: `CREATE USER ${accountSql(acct)}${auth};`, password: !!a.password },
      ];
      if (a.roles.length) {
        out.push({ sql: `GRANT ${a.roles.map(accountSql).join(', ')} TO ${accountSql(acct)};` });
        out.push({ sql: `SET DEFAULT ROLE ALL TO ${accountSql(acct)};` });
      }
      return out;
    }
    case 'update': {
      const out: { sql: string; password?: boolean }[] = [];
      if (a.password !== undefined) out.push({ sql: `ALTER USER ${accountSql(acct)} IDENTIFIED BY ?;`, password: true });
      if (a.locked !== undefined) out.push({ sql: `ALTER USER ${accountSql(acct)} ACCOUNT ${a.locked ? 'LOCK' : 'UNLOCK'};` });
      if (a.expirePassword) out.push({ sql: `ALTER USER ${accountSql(acct)} PASSWORD EXPIRE;` });
      if (a.maxUserConnections !== undefined)
        out.push({
          sql: `ALTER USER ${accountSql(acct)} WITH MAX_USER_CONNECTIONS ${Math.max(0, Math.trunc(a.maxUserConnections))};`,
        });
      const renamed = { user: a.newUser ?? a.user, host: a.newHost ?? a.host };
      // Rename last, so the statements above still find the account.
      if (!sameAccount(renamed, acct)) out.push({ sql: `RENAME USER ${accountSql(acct)} TO ${accountSql(renamed)};` });
      return out;
    }
    case 'drop':
      return [{ sql: `DROP USER ${accountSql(acct)};` }];
    case 'membership':
      return a.grant
        ? [
            { sql: `GRANT ${accountSql(a.role)} TO ${accountSql(acct)};` },
            // Make granted roles active at login, like group membership elsewhere.
            { sql: `SET DEFAULT ROLE ALL TO ${accountSql(acct)};` },
          ]
        : [{ sql: `REVOKE ${accountSql(a.role)} FROM ${accountSql(acct)};` }];
  }
}

/* ---------------------------------------------------------------- */
/* SHOW GRANTS parsing                                               */
/* ---------------------------------------------------------------- */

const ACCT = '`((?:[^`]|``)*)`@`((?:[^`]|``)*)`';
const unq = (s: string) => s.replace(/``/g, '`');

/** Split "SELECT, INSERT (`a`, `b`), UPDATE" on top-level commas. */
function splitPrivileges(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of list) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Turn SHOW GRANTS FOR lines into privileges and role grants. */
export function parseGrants(lines: string[]): { privileges: PrivilegeGrant[]; roles: RoleGrant[] } {
  const privileges: PrivilegeGrant[] = [];
  const roles: RoleGrant[] = [];
  const roleLine = new RegExp(`^GRANT ((?:${ACCT})(?:\\s*,\\s*${ACCT})*) TO ${ACCT}( WITH ADMIN OPTION)?$`);
  for (const raw of lines) {
    const line = raw.trim().replace(/;$/, '');
    if (roleLine.test(line)) {
      const admin = line.endsWith(' WITH ADMIN OPTION');
      const list = line.slice(6, line.lastIndexOf(' TO '));
      for (const m of list.matchAll(new RegExp(ACCT, 'g'))) roles.push({ user: unq(m[1]!), host: unq(m[2]!), admin });
      continue;
    }
    const m = /^GRANT (.+?) ON (?:(FUNCTION|PROCEDURE) )?(\*|`(?:[^`]|``)*`)\.(\*|`(?:[^`]|``)*`) TO .+?( WITH GRANT OPTION)?$/.exec(
      line,
    );
    if (!m) continue;
    const [, list, routine, dbPart, tablePart, grantOption] = m;
    if (/^PROXY$/i.test(list!.trim())) continue;
    const db = dbPart === '*' ? null : unq(dbPart!.slice(1, -1));
    const table = tablePart === '*' ? null : unq(tablePart!.slice(1, -1));
    const parts = splitPrivileges(list!);
    privileges.push({
      level: db === null ? 'global' : table === null ? 'database' : 'table',
      db: db === null ? null : table === null ? unescapeGrantDb(db) : db,
      table,
      routine: routine ?? null,
      privileges: parts.filter((p) => !p.includes('(')).map((p) => (p === 'ALL' ? 'ALL PRIVILEGES' : p)),
      columns: parts.filter((p) => p.includes('(')),
      grantOption: !!grantOption,
    });
  }
  return { privileges, roles };
}
