import type mysql from 'mysql2/promise';
import {
  accountSql,
  databasePresetSql,
  grantChangesSql,
  isSystemAccount,
  parseGrants,
  sameAccount,
  userActionSql,
  validateAccount,
  type Account,
  type DatabasePreset,
  type GrantChange,
  type UserAction,
  type UserDetail,
  type UserSummary,
  type UsersResponse,
} from '../shared/users.js';
import { exec, queryObjects, queryRaw, type DbContext } from './client.js';
import { UserError } from './errors.js';
import { READONLY_MESSAGE } from './rows.js';

interface UserRow {
  user: string;
  host: string;
  locked: string;
  expired: string;
  plugin: string;
  has_password: string;
  super: string;
  max_conn: string;
  changed: string | null;
}

async function currentAccount(pool: mysql.Pool): Promise<Account> {
  const [r] = await queryObjects<{ u: string }>(pool, 'SELECT CURRENT_USER() AS u');
  const at = r!.u.lastIndexOf('@');
  return { user: r!.u.slice(0, at), host: r!.u.slice(at + 1) };
}

async function showGrants(pool: mysql.Pool, a: Account): Promise<string[]> {
  const r = await queryRaw(pool, `SHOW GRANTS FOR ${accountSql(a)}`);
  return r.rows.map((row) => row[0] ?? '');
}

async function canCreateUsers(pool: mysql.Pool): Promise<boolean> {
  const grants = await queryRaw(pool, 'SHOW GRANTS').then((r) => r.rows.map((x) => x[0] ?? ''));
  return grants.some((g) => /^GRANT (ALL PRIVILEGES|.*\bCREATE USER\b).* ON \*\.\* /.test(g));
}

export async function listUsers(ctx: DbContext): Promise<UsersResponse> {
  const current = await currentAccount(ctx.pool);
  let rows: UserRow[];
  let edges: { from_user: string; from_host: string; to_user: string; to_host: string }[] = [];
  try {
    rows = await queryObjects<UserRow>(
      ctx.pool,
      `SELECT user, host, account_locked AS locked, password_expired AS expired, plugin,
              authentication_string <> '' AS has_password, super_priv = 'Y' AS super,
              max_user_connections AS max_conn, password_last_changed AS changed
       FROM mysql.user ORDER BY user, host`,
    );
    edges = await queryObjects<(typeof edges)[number]>(
      ctx.pool,
      'SELECT from_user, from_host, to_user, to_host FROM mysql.role_edges',
    ).catch(() => []);
  } catch (e) {
    // 1142: no SELECT on mysql.user. Show just yourself, from SHOW GRANTS.
    if ((e as { errno?: number }).errno !== 1142) throw e;
    const { roles } = parseGrants(await showGrants(ctx.pool, current));
    return {
      status: 'limited',
      current,
      canManage: false,
      users: [
        {
          ...current,
          isRole: false,
          isSystem: false,
          locked: false,
          passwordExpired: false,
          hasPassword: true,
          plugin: '',
          superuser: false,
          memberOf: roles.map((r) => ({ user: r.user, host: r.host })),
          maxUserConnections: 0,
          passwordLastChanged: null,
        },
      ],
    };
  }

  const roleNames = new Set(edges.map((e) => `${e.from_user}@${e.from_host}`));
  const users = rows.map((r): UserSummary => {
    const a = { user: r.user, host: r.host };
    return {
      ...a,
      // CREATE ROLE makes a locked account without a password; granted ones are roles for sure.
      isRole: roleNames.has(`${r.user}@${r.host}`) || (r.locked === 'Y' && r.has_password !== '1' && !isSystemAccount(a)),
      isSystem: isSystemAccount(a),
      locked: r.locked === 'Y',
      passwordExpired: r.expired === 'Y',
      hasPassword: r.has_password === '1',
      plugin: r.plugin,
      superuser: r.super === '1',
      memberOf: edges
        .filter((e) => e.to_user === r.user && e.to_host === r.host)
        .map((e) => ({ user: e.from_user, host: e.from_host })),
      maxUserConnections: Number(r.max_conn),
      passwordLastChanged: r.changed,
    };
  });
  return { status: 'ok', current, canManage: await canCreateUsers(ctx.pool).catch(() => false), users };
}

export async function getUser(ctx: DbContext, a: Account): Promise<UserDetail> {
  const list = await listUsers(ctx);
  const summary = list.users.find((u) => sameAccount(u, a));
  if (!summary) throw new UserError(`Account ${a.user}@${a.host} not found`, 404);
  let grants: string[];
  try {
    grants = await showGrants(ctx.pool, a);
  } catch (e) {
    if ((e as { errno?: number }).errno === 1044 || (e as { errno?: number }).errno === 1142)
      throw new UserError("You don't have permission to see this account's privileges.", 403);
    throw e;
  }
  const { privileges, roles } = parseGrants(grants);
  const members = list.users.filter((u) => u.memberOf.some((m) => sameAccount(m, a))).map((u) => ({ user: u.user, host: u.host }));
  return { summary, grants, privileges, roles, members };
}

async function run(pool: mysql.Pool, statements: { sql: string; password?: boolean }[], password?: string) {
  const conn = await pool.getConnection();
  try {
    for (const s of statements) await conn.query(s.sql, s.password ? [password ?? ''] : []);
  } finally {
    conn.release();
  }
}

export async function runUserAction(ctx: DbContext, a: UserAction): Promise<{ ok: true; message: string; user?: Account }> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  const acct = { user: a.user, host: a.host };
  const invalid = validateAccount(acct);
  if (invalid) throw new UserError(invalid);
  if (isSystemAccount(acct)) throw new UserError('MySQL manages its own system accounts; leave them as they are.', 403);

  if (a.action === 'drop' || (a.action === 'update' && (a.newUser !== undefined || a.newHost !== undefined))) {
    const me = await currentAccount(ctx.pool);
    if (sameAccount(me, acct))
      throw new UserError('That is the account mysqldeck is connected as. Change it from another account.', 409);
  }
  if (a.action === 'update') {
    const renamed = { user: a.newUser ?? a.user, host: a.newHost ?? a.host };
    const bad = validateAccount(renamed);
    if (bad) throw new UserError(bad);
  }

  await run(ctx.pool, userActionSql(a), a.action === 'create' || a.action === 'update' ? a.password : undefined);

  const label = `${a.user}@${a.host}`;
  switch (a.action) {
    case 'create':
      return { ok: true, message: `Created ${a.role ? 'role' : 'user'} ${label}`, user: acct };
    case 'update': {
      const user = { user: a.newUser ?? a.user, host: a.newHost ?? a.host };
      return { ok: true, message: `Saved ${user.user}@${user.host}`, user };
    }
    case 'drop':
      return { ok: true, message: `Dropped ${label}` };
    case 'membership':
      return {
        ok: true,
        message: `${a.grant ? 'Granted' : 'Revoked'} ${a.role.user}@${a.role.host} ${a.grant ? 'to' : 'from'} ${label}`,
      };
  }
}

export async function applyGrants(
  ctx: DbContext,
  a: Account,
  changes: GrantChange[],
): Promise<{ ok: true; message: string; statements: string[] }> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  let statements: string[];
  try {
    statements = grantChangesSql(a, changes);
  } catch (e) {
    throw new UserError((e as Error).message);
  }
  // Account-management statements can't run inside a transaction; apply them one by one.
  for (const s of statements) await exec(ctx.pool, s);
  const n = changes.length;
  return { ok: true, message: `Applied ${n} privilege change${n === 1 ? '' : 's'}`, statements };
}

export async function applyDatabasePreset(
  ctx: DbContext,
  a: Account,
  db: string,
  preset: DatabasePreset,
): Promise<{ ok: true; message: string }> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  const [revoke, ...grants] = databasePresetSql(a, db, preset);
  try {
    await exec(ctx.pool, revoke!);
  } catch (e) {
    // 1141: there was no grant to revoke.
    if ((e as { errno?: number }).errno !== 1141) throw e;
  }
  for (const g of grants) await exec(ctx.pool, g);
  return { ok: true, message: `${a.user}@${a.host} now has ${preset === 'none' ? 'no access to' : `${preset} access to`} ${db}` };
}
