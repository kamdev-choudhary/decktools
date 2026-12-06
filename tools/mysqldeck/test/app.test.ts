import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redact, resolveConfig, type CliOptions } from '../src/cli/config.js';
import type { DatabaseManager } from '../src/db/index.js';
import { parseConnection } from '../src/db/manager.js';
import { createApp, CSRF_HEADER, SESSION_COOKIE } from '../src/server/app.js';

// These names are a contract with browsers that already have mysqldeck open
// and with the bundled UI; changing them logs people out or breaks every API call.
describe('mysqldeck HTTP contract', () => {
  const manager = {} as DatabaseManager; // not reached by these requests
  const app = createApp({
    manager,
    auth: { username: 'admin', password: 'pw' },
    basePath: '',
    webRoot: '/nonexistent',
  }).app;

  it('keeps the mysqldeck CSRF header and session cookie', async () => {
    assert.equal(CSRF_HEADER, 'x-mysqldeck');
    assert.equal(SESSION_COOKIE, 'mysqldeck_session');
    assert.equal((await app.request('/api/auth/session')).status, 403);
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'x-mysqldeck': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'pw' }),
    });
    assert.match(res.headers.get('set-cookie') ?? '', /^mysqldeck_session=/);
  });

  it('exempts only GET export/dump downloads from the CSRF header', async () => {
    // Past the CSRF check these fail the session check instead (401).
    assert.equal((await app.request('/api/db/app/export')).status, 401);
    assert.equal((await app.request('/api/db/app/dump')).status, 401);
    assert.equal((await app.request('/api/db/app/export', { method: 'POST' })).status, 403);
    assert.equal((await app.request('/api/db/app/tables')).status, 403);
  });
});

describe('mysqldeck CLI config', () => {
  const opts: CliOptions = {
    port: 47915,
    host: '127.0.0.1',
    user: 'admin',
    auth: true,
    basePath: 'db/',
    open: false,
    readonly: false,
    ssl: false,
    maxRows: 2000,
  };

  it('reads MYSQLDECK_PASSWORD, then MYSQL_URL before DATABASE_URL', () => {
    process.env.MYSQLDECK_PASSWORD = 'env-pw';
    process.env.DATABASE_URL = 'mysql://localhost/other';
    process.env.MYSQL_URL = 'mysql://localhost/app';
    try {
      const config = resolveConfig(undefined, opts);
      assert.equal(config.connectionString, 'mysql://localhost/app');
      assert.deepEqual(config.auth, { username: 'admin', password: 'env-pw', generated: false });
      assert.equal(config.basePath, '/db');
      assert.equal(resolveConfig('mysql://other/x', opts).connectionString, 'mysql://other/x');
      delete process.env.MYSQL_URL;
      assert.equal(resolveConfig(undefined, opts).connectionString, 'mysql://localhost/other');
    } finally {
      delete process.env.MYSQLDECK_PASSWORD;
      delete process.env.DATABASE_URL;
      delete process.env.MYSQL_URL;
    }
  });

  it('redacts connection strings for display', () => {
    assert.equal(redact(''), '(MYSQL_* environment defaults)');
    assert.equal(redact('mysql://me:secret@db/app'), 'mysql://me:****@db/app');
  });
});

describe('connection strings', () => {
  const env = {};

  it('parses mysql:// URLs with encoded credentials', () => {
    const o = parseConnection('mysql://app%40x:p%2Fw@db.internal:3307/shop', false, env);
    assert.equal(o.host, 'db.internal');
    assert.equal(o.port, 3307);
    assert.equal(o.user, 'app@x');
    assert.equal(o.password, 'p/w');
    assert.equal(o.database, 'shop');
    assert.equal(o.ssl, undefined);
  });

  it('understands sockets, TLS modes and mariadb://', () => {
    assert.equal(parseConnection('mysql://root@localhost/x?socket=/tmp/m.sock', false, env).socketPath, '/tmp/m.sock');
    assert.deepEqual(parseConnection('mysql://h/x?ssl-mode=REQUIRED', false, env).ssl, { rejectUnauthorized: false });
    assert.deepEqual(parseConnection('mysql://h/x?ssl-mode=VERIFY_IDENTITY', false, env).ssl, {
      rejectUnauthorized: true,
    });
    assert.deepEqual(parseConnection('mysqls://h/x', false, env).ssl, { rejectUnauthorized: true });
    assert.deepEqual(parseConnection('mariadb://h/x', true, env).ssl, { rejectUnauthorized: false });
  });

  it('falls back to the MYSQL_* environment and refuses other schemes', () => {
    const o = parseConnection('', false, { MYSQL_HOST: 'envhost', MYSQL_TCP_PORT: '3310', MYSQL_USER: 'u', MYSQL_PWD: 'p' });
    assert.deepEqual([o.host, o.port, o.user, o.password], ['envhost', 3310, 'u', 'p']);
    assert.throws(() => parseConnection('postgres://h/x', false, env), /Unsupported scheme/);
  });
});
