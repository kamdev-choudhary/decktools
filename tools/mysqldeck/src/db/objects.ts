import type { DbObjects, ObjectAction, ObjectDetail, ObjectKind } from '../shared/types.js';
import { exec, queryObjects, queryRaw, type DbContext } from './client.js';
import { UserError } from './errors.js';
import { READONLY_MESSAGE } from './rows.js';
import { qualified, quoteIdent, ScriptScanner, stripLeadingComments } from './sql.js';

const KEYWORD: Record<ObjectKind, string> = {
  function: 'FUNCTION',
  procedure: 'PROCEDURE',
  trigger: 'TRIGGER',
  event: 'EVENT',
};

/** Column of SHOW CREATE … holding the statement. */
const CREATE_COLUMN: Record<ObjectKind, number> = { function: 2, procedure: 2, trigger: 2, event: 3 };

export async function listObjects(ctx: DbContext): Promise<DbObjects> {
  const [routines, params, triggers, events, scheduler] = await Promise.all([
    queryObjects<{ name: string; type: string; returns: string | null; deterministic: string }>(
      ctx.pool,
      `SELECT routine_name AS name, routine_type AS type, dtd_identifier AS returns, is_deterministic AS deterministic
       FROM information_schema.routines WHERE routine_schema = ? ORDER BY routine_name`,
      [ctx.database],
    ),
    queryObjects<{ routine: string; type: string; mode: string | null; name: string | null; dtd: string }>(
      ctx.pool,
      `SELECT specific_name AS routine, routine_type AS type, parameter_mode AS mode, parameter_name AS name, dtd_identifier AS dtd
       FROM information_schema.parameters WHERE specific_schema = ? AND ordinal_position > 0
       ORDER BY specific_name, ordinal_position`,
      [ctx.database],
    ),
    queryObjects<{ name: string; table: string; timing: string; event: string }>(
      ctx.pool,
      `SELECT trigger_name AS name, event_object_table AS \`table\`, action_timing AS timing, event_manipulation AS event
       FROM information_schema.triggers WHERE trigger_schema = ? ORDER BY event_object_table, action_timing, event_manipulation, action_order`,
      [ctx.database],
    ),
    queryObjects<{
      name: string;
      status: string;
      type: string;
      at: string | null;
      value: string | null;
      field: string | null;
    }>(
      ctx.pool,
      `SELECT event_name AS name, status, event_type AS type, execute_at AS at, interval_value AS value, interval_field AS field
       FROM information_schema.events WHERE event_schema = ? ORDER BY event_name`,
      [ctx.database],
    ),
    queryObjects<{ v: string }>(ctx.pool, 'SELECT @@event_scheduler AS v').catch(() => [{ v: 'unknown' }]),
  ]);

  const paramList = (name: string, type: string) =>
    params
      .filter((p) => p.routine === name && p.type === type)
      .map((p) => [p.mode, p.name, p.dtd].filter(Boolean).join(' '))
      .join(', ');

  const routine = (r: (typeof routines)[number]) => ({
    name: r.name,
    params: paramList(r.name, r.type),
    returns: r.type === 'FUNCTION' ? r.returns : null,
    deterministic: r.deterministic === 'YES',
  });

  return {
    functions: routines.filter((r) => r.type === 'FUNCTION').map(routine),
    procedures: routines.filter((r) => r.type === 'PROCEDURE').map(routine),
    triggers: triggers.map((t) => ({ name: t.name, table: t.table, timing: `${t.timing} ${t.event}` })),
    events: events.map((e) => ({
      name: e.name,
      enabled: e.status === 'ENABLED',
      schedule: e.type === 'RECURRING' ? `every ${e.value} ${e.field}` : `at ${e.at}`,
    })),
    eventScheduler: scheduler[0]?.v ?? 'unknown',
  };
}

/** SHOW CREATE … text, or null when MySQL hides it (you are not the definer and lack SHOW_ROUTINE). */
async function showCreate(ctx: DbContext, kind: ObjectKind, name: string): Promise<string | null> {
  try {
    const r = await queryRaw(ctx.pool, `SHOW CREATE ${KEYWORD[kind]} ${qualified(ctx.database, name)}`);
    if (!r.rows.length) throw new UserError(`That ${kind} no longer exists.`, 404);
    return r.rows[0]![CREATE_COLUMN[kind]] ?? null;
  } catch (e) {
    // 1305 does not exist, 1360 trigger does not exist, 1539 unknown event
    const errno = (e as { errno?: number }).errno;
    if (errno === 1305 || errno === 1360 || errno === 1539) throw new UserError(`That ${kind} no longer exists.`, 404);
    throw e;
  }
}

const prop = (label: string, value: string | null | undefined): [string, string][] =>
  value === null || value === undefined || value === '' ? [] : [[label, value]];

export async function getObject(ctx: DbContext, kind: ObjectKind, name: string): Promise<ObjectDetail> {
  const definition = await showCreate(ctx, kind, name);
  const hidden = definition === null;
  const base = {
    kind,
    name,
    schema: ctx.database,
    definition:
      definition ??
      `-- MySQL won't show this definition: you are not its definer and lack the SHOW_ROUTINE privilege.`,
    editable: !hidden && !ctx.readonly,
  };

  switch (kind) {
    case 'function':
    case 'procedure': {
      const [r] = await queryObjects<{
        returns: string | null;
        definer: string;
        security: string;
        deterministic: string;
        access: string;
        created: string;
        altered: string;
        comment: string;
      }>(
        ctx.pool,
        `SELECT dtd_identifier AS returns, definer, security_type AS security, is_deterministic AS deterministic,
                sql_data_access AS access, created, last_altered AS altered, routine_comment AS comment
         FROM information_schema.routines WHERE routine_schema = ? AND routine_name = ? AND routine_type = ?`,
        [ctx.database, name, KEYWORD[kind]],
      );
      if (!r) throw new UserError(`That ${kind} no longer exists.`, 404);
      const params = await queryObjects<{ p: string }>(
        ctx.pool,
        `SELECT CONCAT_WS(' ', parameter_mode, parameter_name, dtd_identifier) AS p FROM information_schema.parameters
         WHERE specific_schema = ? AND specific_name = ? AND routine_type = ? AND ordinal_position > 0 ORDER BY ordinal_position`,
        [ctx.database, name, KEYWORD[kind]],
      );
      const args = params.map((p) => p.p).join(', ');
      return {
        ...base,
        title: `${name}(${args})`,
        properties: [
          ['Kind', kind],
          ['Parameters', args || '(none)'],
          ...prop('Returns', kind === 'function' ? r.returns : null),
          ['Deterministic', r.deterministic === 'YES' ? 'yes' : 'no'],
          ['Data access', r.access.toLowerCase().replace(/_/g, ' ')],
          ['Security', r.security === 'DEFINER' ? 'definer (runs as its definer)' : 'invoker'],
          ['Definer', r.definer],
          ['Created', r.created],
          ['Last changed', r.altered],
          ...prop('Comment', r.comment),
        ],
      };
    }
    case 'trigger': {
      const [t] = await queryObjects<{
        table: string;
        timing: string;
        event: string;
        definer: string;
        created: string | null;
        order: string;
      }>(
        ctx.pool,
        `SELECT event_object_table AS \`table\`, action_timing AS timing, event_manipulation AS event, definer, created,
                action_order AS \`order\`
         FROM information_schema.triggers WHERE trigger_schema = ? AND trigger_name = ?`,
        [ctx.database, name],
      );
      if (!t) throw new UserError('That trigger no longer exists.', 404);
      return {
        ...base,
        title: name,
        properties: [
          ['Table', t.table],
          ['Fires', `${t.timing} ${t.event}, for each row`],
          ['Order', t.order],
          ['Definer', t.definer],
          ...prop('Created', t.created),
        ],
      };
    }
    case 'event': {
      const [e] = await queryObjects<{
        status: string;
        type: string;
        at: string | null;
        value: string | null;
        field: string | null;
        starts: string | null;
        ends: string | null;
        last: string | null;
        completion: string;
        definer: string;
        comment: string;
      }>(
        ctx.pool,
        `SELECT status, event_type AS type, execute_at AS at, interval_value AS value, interval_field AS field,
                starts, ends, last_executed AS last, on_completion AS completion, definer, event_comment AS comment
         FROM information_schema.events WHERE event_schema = ? AND event_name = ?`,
        [ctx.database, name],
      );
      if (!e) throw new UserError('That event no longer exists.', 404);
      return {
        ...base,
        title: name,
        enabled: e.status === 'ENABLED',
        properties: [
          ['Status', e.status.toLowerCase().replace(/_/g, ' ')],
          ['Schedule', e.type === 'RECURRING' ? `every ${e.value} ${e.field}` : `once, at ${e.at}`],
          ...prop('Starts', e.starts),
          ...prop('Ends', e.ends),
          ['Last run', e.last ?? 'never'],
          ['When done', e.completion === 'PRESERVE' ? 'keep the event' : 'drop the event'],
          ['Definer', e.definer],
          ...prop('Comment', e.comment),
        ],
      };
    }
  }
}

const NAME_AFTER = (kw: string) =>
  new RegExp(`\\b${kw}\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:(?:\`(?:[^\`]|\`\`)+\`|\\w+)\\s*\\.\\s*)?(\`(?:[^\`]|\`\`)+\`|\\w+)`, 'i');

/** The one statement in an edited definition, without DELIMITER lines or a trailing delimiter. */
function singleStatement(sql: string): string {
  const statements = new ScriptScanner().push(sql, true);
  if (statements.length !== 1) throw new UserError('The definition must be exactly one CREATE statement.');
  return statements[0]!.sql;
}

export async function runObjectAction(
  ctx: DbContext,
  a: ObjectAction,
): Promise<{ ok: true; message: string; name?: string }> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  const kw = KEYWORD[a.kind];
  const target = qualified(ctx.database, a.name);

  if (a.action === 'drop') {
    await exec(ctx.pool, `DROP ${kw} ${target}`);
    return { ok: true, message: `Dropped ${a.kind} ${a.name}` };
  }
  if (a.action === 'enable' || a.action === 'disable') {
    await exec(ctx.pool, `ALTER EVENT ${target} ${a.action === 'enable' ? 'ENABLE' : 'DISABLE'}`);
    return { ok: true, message: `${a.action === 'enable' ? 'Enabled' : 'Disabled'} event ${a.name}` };
  }

  if (a.action !== 'replace') throw new UserError('Unknown action');
  // replace: MySQL has no CREATE OR REPLACE for these, so drop and recreate, putting the old one back on failure.
  const sql = singleStatement(a.sql);
  const head = stripLeadingComments(sql);
  if (!new RegExp(`^create\\s+(definer\\s*=\\s*\\S+\\s+)?(\\w+\\s+)*?${kw}\\b`, 'i').test(head))
    throw new UserError(`The definition must be a CREATE ${kw} statement.`);
  const m = NAME_AFTER(kw).exec(head);
  const newName = m ? m[1]!.replace(/^`|`$/g, '').replace(/``/g, '`') : a.name;

  const old = await showCreate(ctx, a.kind, a.name);
  if (old === null) throw new UserError(`You can't see this ${a.kind}'s definition, so it can't be replaced safely.`);
  const conn = await ctx.pool.getConnection();
  try {
    await conn.query(`USE ${quoteIdent(ctx.database)}`);
    await conn.query(`DROP ${kw} ${target}`);
    try {
      await conn.query(sql);
    } catch (e) {
      await conn.query(old).catch((restoreErr: Error) => {
        (e as Error).message += ` (and restoring the previous version failed: ${restoreErr.message})`;
      });
      throw e;
    }
  } finally {
    conn.release();
  }
  return { ok: true, message: `Saved ${newName}`, name: newName };
}
