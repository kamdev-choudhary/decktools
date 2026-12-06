import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, KeyRound, LayoutList, Pencil, Search, ShieldCheck, Trash2, User, UsersRound, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  accountLabel,
  grantChangesSql,
  isSystemAccount,
  PRIVILEGE_HINT,
  PRIVILEGES,
  sameAccount,
  type Account,
  type GrantChange,
  type GrantLevel,
  type UserDetail,
  type UserSummary,
} from '@shared/users';
import { api } from '@/api/client';
import { keys, useDatabases, useTables } from '@/api/hooks';
import { Combobox } from '@deck/ui/components/combobox';
import { CenteredSpinner, ErrorAlert, errorMessage, Spinner } from '@/components/app/feedback';
import {
  DatabasePresetDialog,
  DropUserDialog,
  EditUserDialog,
  PasswordDialog,
  useUserAction,
  usersKey,
} from '@/components/app/users/UserDialogs';
import { SqlPreview } from '@/components/app/structure/StructureDialogs';
import { Badge } from '@deck/ui/components/badge';
import { Button } from '@deck/ui/components/button';
import { Checkbox } from '@deck/ui/components/checkbox';
import { Input } from '@deck/ui/components/input';
import { Tabs, TabsList, TabsTrigger } from '@deck/ui/components/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@deck/ui/components/tooltip';
import { navigate, userHref, usersHref } from '@/lib/router';
import { cn } from '@deck/ui/lib/utils';
import { badgeClass, userBadges } from './UsersView';

const TABS: { value: GrantLevel; label: string }[] = [
  { value: 'global', label: 'Server-wide' },
  { value: 'database', label: 'Databases' },
  { value: 'table', label: 'Tables & views' },
];
const ROW_CAP = 300;

/** Compact column headers for the grid; the tooltip has the full name. */
const SHORT: Record<string, string> = {
  'CREATE TEMPORARY TABLES': 'TEMP TABLES',
  'LOCK TABLES': 'LOCK',
  'CREATE VIEW': 'CREATE VIEW',
  'SHOW VIEW': 'SHOW VIEW',
  'CREATE ROUTINE': 'CREATE ROUTINE',
  'ALTER ROUTINE': 'ALTER ROUTINE',
  REFERENCES: 'REFS',
};

/** One grantable target: *.*, a database, or a table. */
interface GrantRow {
  level: GrantLevel;
  db: string | null;
  table: string | null;
  /** Privileges granted directly on it. */
  granted: string[];
}

const cellKey = (r: GrantRow, p: string) => JSON.stringify([r.level, r.db, r.table, p]);
const rowId = (r: GrantRow) => JSON.stringify([r.level, r.db, r.table]);
const hasDirect = (r: GrantRow, p: string) => r.granted.includes(p) || r.granted.includes('ALL PRIVILEGES');

export function UserView({ db, account, readonly }: { db: string; account: Account; readonly: boolean }) {
  const qc = useQueryClient();
  const detail = useQuery({
    queryKey: [...keys.db(db), 'user', account.user, account.host],
    queryFn: () => api.user(db, account),
    retry: false,
  });
  const users = useQuery({ queryKey: usersKey(db), queryFn: () => api.users(db) });
  const [dialog, setDialog] = useState<'edit' | 'password' | 'drop' | 'preset' | null>(null);
  const [presetDb, setPresetDb] = useState<string | undefined>();
  const [pending, setPending] = useState<Map<string, boolean>>(new Map());
  const membership = useUserAction(db);

  const save = useMutation({
    mutationFn: (changes: GrantChange[]) => api.grants(db, account, changes),
    onSuccess: (r) => {
      toast.success(r.message);
      setPending(new Map());
      void qc.invalidateQueries({ queryKey: [...keys.db(db), 'user'] });
    },
    onError: (e) => toast.error('Couldn’t save the privileges', { description: errorMessage(e) }),
  });

  if (detail.isPending || users.isPending) return <CenteredSpinner />;
  if (detail.isError) return <ErrorAlert error={detail.error} className="m-6 w-auto" />;
  if (users.isError) return <ErrorAlert error={users.error} className="m-6 w-auto" />;

  const d = detail.data;
  const u = d.summary;
  const { current, canManage } = users.data;
  const isMe = sameAccount(u, current);
  const editable = !readonly && canManage && !u.isSystem;
  const others = users.data.users.filter((x) => !x.isSystem && !sameAccount(x, u));

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto w-full max-w-6xl space-y-6 px-4 py-6 md:px-6">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <a href={usersHref(db)} className="hover:text-foreground hover:underline">
                Users
              </a>
              <span>/</span>
              {u.isRole ? <UsersRound className="size-3.5" /> : <User className="size-3.5" />}
              {u.isSystem ? 'Built-in account' : u.isRole ? 'Role' : 'User'}
            </div>
            <h1 className="flex flex-wrap items-center gap-2 font-mono text-xl font-semibold break-all">
              <span>
                {u.user || '(anonymous)'}
                <span className="font-normal text-muted-foreground">@{u.host}</span>
              </span>
              {isMe && <Badge variant="outline">you</Badge>}
              {userBadges(u).map((b) => (
                <Badge key={b.label} variant="outline" className={cn('font-sans', badgeClass(b.tone))}>
                  {b.label}
                </Badge>
              ))}
            </h1>
          </div>
          {editable && (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => setDialog('edit')}>
                <Pencil /> Edit
              </Button>
              {!u.isRole && (
                <Button variant="outline" size="sm" onClick={() => setDialog('password')}>
                  <KeyRound /> Change password
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => (setPresetDb(undefined), setDialog('preset'))}>
                <LayoutList /> Set database access…
              </Button>
              {!isMe && (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  onClick={() => setDialog('drop')}
                >
                  <Trash2 /> Drop
                </Button>
              )}
            </div>
          )}
        </header>

        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_17rem]">
          <div className="min-w-0 space-y-6">
            {u.superuser && (
              <p className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/5 px-4 py-3 text-sm">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-warning" />
                <span>
                  {accountLabel(u)} has every privilege on <span className="font-mono">*.*</span>, so the database and
                  table grants below don’t limit what it can do.
                </span>
              </p>
            )}
            <PrivilegeGrid
              db={db}
              detail={d}
              pending={pending}
              setPending={setPending}
              editable={editable}
              onPreset={(name) => (setPresetDb(name), setDialog('preset'))}
            />
            {pending.size > 0 && (
              <div className="sticky bottom-4 z-10 space-y-3 rounded-lg border bg-background p-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-sm">
                    <b className="tabular-nums">{pending.size}</b> unsaved change{pending.size === 1 ? '' : 's'}
                  </span>
                  <div className="flex-1" />
                  <Button variant="ghost" size="sm" disabled={save.isPending} onClick={() => setPending(new Map())}>
                    Discard
                  </Button>
                  <Button size="sm" disabled={save.isPending} onClick={() => save.mutate(changesOf(pending))}>
                    {save.isPending && <Spinner className="text-current" />}
                    Save changes
                  </Button>
                </div>
                <SqlPreview statements={grantChangesSql(u, changesOf(pending))} />
              </div>
            )}
            <ShowGrants detail={d} />
          </div>

          <aside className="h-fit space-y-4">
            <dl className="divide-y overflow-hidden rounded-lg border text-sm">
              {!u.isRole && <Prop label="Authentication">{u.plugin || '—'}</Prop>}
              {!u.isRole && (
                <Prop label="Password">
                  {!u.hasPassword ? 'none' : u.passwordExpired ? 'expired' : 'set'}
                  {u.passwordLastChanged && (
                    <span className="block text-xs text-muted-foreground">changed {u.passwordLastChanged}</span>
                  )}
                </Prop>
              )}
              {!u.isRole && <Prop label="Account">{u.locked ? 'locked' : 'can log in'}</Prop>}
              {!u.isRole && (
                <Prop label="Max connections">{u.maxUserConnections ? u.maxUserConnections : 'server limit'}</Prop>
              )}
            </dl>

            <MembershipList
              db={db}
              title="Roles"
              hint={`${accountLabel(u)} gets the privileges of these roles.`}
              items={d.roles}
              options={others.filter((x) => x.isRole && !d.roles.some((r) => sameAccount(r, x)))}
              editable={editable}
              busy={membership.isPending}
              onAdd={(r) =>
                membership.mutate({ action: 'membership', user: u.user, host: u.host, role: r, grant: true })
              }
              onRemove={(r) =>
                membership.mutate({ action: 'membership', user: u.user, host: u.host, role: r, grant: false })
              }
            />
            {u.isRole && (
              <MembershipList
                db={db}
                title="Granted to"
                hint={`These accounts get the privileges of ${accountLabel(u)}.`}
                items={d.members}
                options={others.filter((x) => !d.members.some((m) => sameAccount(m, x)))}
                editable={editable}
                busy={membership.isPending}
                onAdd={(m) =>
                  membership.mutate({ action: 'membership', user: m.user, host: m.host, role: u, grant: true })
                }
                onRemove={(m) =>
                  membership.mutate({ action: 'membership', user: m.user, host: m.host, role: u, grant: false })
                }
              />
            )}
            {membership.error && (
              <p className="font-mono text-xs whitespace-pre-wrap text-destructive">{errorMessage(membership.error)}</p>
            )}
          </aside>
        </div>
      </div>

      {dialog === 'edit' && (
        <EditUserDialog
          db={db}
          summary={u}
          current={isMe}
          onClose={() => setDialog(null)}
          onRenamed={(a) => navigate(userHref(db, a), true)}
        />
      )}
      {dialog === 'password' && <PasswordDialog db={db} summary={u} onClose={() => setDialog(null)} />}
      {dialog === 'drop' && (
        <DropUserDialog
          db={db}
          summary={u}
          members={d.members}
          onClose={() => setDialog(null)}
          onDropped={() => navigate(usersHref(db), true)}
        />
      )}
      {dialog === 'preset' && (
        <PresetDialogWithDatabases db={db} account={u} initialDatabase={presetDb} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

function PresetDialogWithDatabases({
  db,
  account,
  initialDatabase,
  onClose,
}: {
  db: string;
  account: UserSummary;
  initialDatabase?: string;
  onClose: () => void;
}) {
  const dbs = useDatabases();
  return (
    <DatabasePresetDialog
      db={db}
      account={account}
      databases={(dbs.data?.databases ?? []).filter((x) => !x.system).map((x) => x.name)}
      initialDatabase={initialDatabase}
      onClose={onClose}
    />
  );
}

function Prop({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="px-4 py-2.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-[13px] break-words">{children}</dd>
    </div>
  );
}

function MembershipList({
  db,
  title,
  hint,
  items,
  options,
  editable,
  busy,
  onAdd,
  onRemove,
}: {
  db: string;
  title: string;
  hint: string;
  items: (Account & { admin?: boolean })[];
  options: UserSummary[];
  editable: boolean;
  busy: boolean;
  onAdd: (a: Account) => void;
  onRemove: (a: Account) => void;
}) {
  return (
    <section className="space-y-2 rounded-lg border p-4">
      <div>
        <h2 className="text-sm font-medium">{title}</h2>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      {items.length === 0 && <p className="text-xs text-muted-foreground">None.</p>}
      <div className="flex flex-wrap gap-1.5">
        {items.map((m) => (
          <span
            key={accountLabel(m)}
            className="inline-flex h-7 max-w-full items-center gap-1 rounded-md border pr-1 pl-2 font-mono text-xs"
          >
            <a href={userHref(db, m)} className="truncate hover:underline">
              {accountLabel(m)}
            </a>
            {m.admin && (
              <span className="font-sans text-[10px] text-muted-foreground" title="Can grant it to others">
                admin
              </span>
            )}
            {editable && (
              <button
                type="button"
                disabled={busy}
                className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                aria-label={`Remove ${accountLabel(m)}`}
                onClick={() => onRemove({ user: m.user, host: m.host })}
              >
                <X className="size-3" />
              </button>
            )}
          </span>
        ))}
      </div>
      {editable && (
        <Combobox
          value={undefined}
          onChange={(k) => {
            const a = options.find((o) => accountLabel(o) === k);
            if (a) onAdd({ user: a.user, host: a.host });
          }}
          options={options.map((o) => ({ value: accountLabel(o), hint: o.isRole ? 'role' : 'user' }))}
          placeholder="Add…"
          searchPlaceholder="Search accounts…"
          mono
          disabled={busy}
          className="h-8 w-full text-xs"
        />
      )}
    </section>
  );
}

/* Privileges */

function changesOf(pending: Map<string, boolean>): GrantChange[] {
  return [...pending].map(([k, grant]) => {
    const [level, db, table, privilege] = JSON.parse(k) as [GrantLevel, string | null, string | null, string];
    return { level, db: db ?? undefined, table: table ?? undefined, privilege, grant };
  });
}

/** Grantable rows for each tab: what exists plus whatever already has a grant. */
function useGrantRows(db: string, detail: UserDetail): Record<GrantLevel, GrantRow[]> {
  const dbs = useDatabases();
  const tables = useTables(db);
  return useMemo(() => {
    const byId = new Map<string, GrantRow>();
    const add = (level: GrantLevel, dbName: string | null, table: string | null, granted: string[] = []) => {
      const row: GrantRow = { level, db: dbName, table, granted: [] };
      const existing = byId.get(rowId(row)) ?? byId.set(rowId(row), row).get(rowId(row))!;
      for (const p of granted) if (!existing.granted.includes(p)) existing.granted.push(p);
    };
    add('global', null, null);
    for (const x of dbs.data?.databases ?? []) if (!x.system) add('database', x.name, null);
    for (const t of tables.data ?? []) add('table', t.schema, t.name);
    // Grants come last so their rows keep the order above, with extras (other databases' tables) at the end.
    for (const g of detail.privileges) {
      if (g.routine) continue; // EXECUTE on one routine: shown in SHOW GRANTS only
      add(g.level, g.db, g.table, g.privileges);
    }
    const out: Record<GrantLevel, GrantRow[]> = { global: [], database: [], table: [] };
    for (const r of byId.values()) out[r.level].push(r);
    return out;
  }, [dbs.data, tables.data, detail.privileges]);
}

function PrivilegeGrid({
  db,
  detail,
  pending,
  setPending,
  editable,
  onPreset,
}: {
  db: string;
  detail: UserDetail;
  pending: Map<string, boolean>;
  setPending: (m: Map<string, boolean>) => void;
  editable: boolean;
  onPreset: (db: string) => void;
}) {
  const [tab, setTab] = useState<GrantLevel>('database');
  const [filter, setFilter] = useState('');
  const [onlyGranted, setOnlyGranted] = useState(false);
  const rows = useGrantRows(db, detail);
  const label = accountLabel(detail.summary);

  const has = (r: GrantRow, p: string) => pending.get(cellKey(r, p)) ?? hasDirect(r, p);
  const set = (next: Map<string, boolean>, r: GrantRow, p: string, value: boolean) => {
    if (hasDirect(r, p) === value) next.delete(cellKey(r, p));
    else next.set(cellKey(r, p), value);
  };
  const toggle = (r: GrantRow, p: string) => {
    const next = new Map(pending);
    set(next, r, p, !has(r, p));
    setPending(next);
  };
  const setMany = (list: GrantRow[], p: string, value: boolean) => {
    const next = new Map(pending);
    for (const r of list) set(next, r, p, value);
    setPending(next);
  };

  const counts: Record<GrantLevel, number> = {
    global: rows.global.filter((r) => r.granted.some((p) => p !== 'USAGE')).length,
    database: rows.database.filter((r) => r.granted.length).length,
    table: rows.table.filter((r) => r.granted.length).length,
  };
  const needle = filter.trim().toLowerCase();
  const shown = rows[tab].filter(
    (r) =>
      (!needle || `${r.db ?? ''}.${r.table ?? ''}`.toLowerCase().includes(needle)) &&
      (!onlyGranted || r.granted.length > 0 || [...pending.keys()].some((k) => k.startsWith(rowId(r).slice(0, -1)))),
  );
  const extraGlobal = rows.global[0]?.granted.filter((p) => !PRIVILEGES.global.includes(p) && p !== 'USAGE') ?? [];

  return (
    <section className="overflow-hidden rounded-lg border">
      <div className="space-y-3 border-b px-4 pt-3 pb-3">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 className="text-sm font-medium">Privileges</h2>
          <p className="text-xs text-muted-foreground">
            Granted directly to {label}. It also has whatever its roles have.
          </p>
        </div>
        <Tabs value={tab} onValueChange={(v) => setTab(v as GrantLevel)}>
          <TabsList variant="line" className="h-8 p-0">
            {TABS.map((t) => (
              <TabsTrigger key={t.value} value={t.value} className="px-2.5 text-xs">
                {t.label}
                {counts[t.value] > 0 && (
                  <span className="ml-1 rounded bg-muted px-1 text-[10px] tabular-nums">{counts[t.value]}</span>
                )}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {tab !== 'global' && (
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative w-full max-w-64">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={tab === 'database' ? 'Filter databases…' : 'Filter tables…'}
                className="h-8 pl-8 text-[13px]"
                spellCheck={false}
              />
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox checked={onlyGranted} onCheckedChange={(v) => setOnlyGranted(v === true)} />
              Only show granted
            </label>
          </div>
        )}
      </div>

      {tab === 'global' ? (
        <GlobalList
          row={rows.global[0]!}
          extra={extraGlobal}
          editable={editable}
          has={has}
          changed={(r, p) => pending.has(cellKey(r, p))}
          onToggle={toggle}
        />
      ) : (
        <GrantTable
          level={tab}
          currentDb={db}
          rows={shown}
          total={rows[tab].length}
          editable={editable}
          has={has}
          changed={(r, p) => pending.has(cellKey(r, p))}
          onToggle={toggle}
          onSetMany={setMany}
          onPreset={tab === 'database' ? onPreset : undefined}
        />
      )}
    </section>
  );
}

/** *.* privileges as a checklist: there are too many for grid columns. */
function GlobalList({
  row,
  extra,
  editable,
  has,
  changed,
  onToggle,
}: {
  row: GrantRow;
  extra: string[];
  editable: boolean;
  has: (r: GrantRow, p: string) => boolean;
  changed: (r: GrantRow, p: string) => boolean;
  onToggle: (r: GrantRow, p: string) => void;
}) {
  return (
    <div>
      <p className="border-b px-4 py-2 text-xs text-muted-foreground">
        Server-wide privileges apply to every database, including ones created later. Grant them sparingly.
      </p>
      <div className="grid gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
        {PRIVILEGES.global.map((p) => (
          <label
            key={p}
            className={cn(
              'flex items-start gap-2.5 px-4 py-2',
              editable && 'cursor-pointer',
              changed(row, p) && 'bg-warning/10',
            )}
          >
            <Checkbox
              className="mt-0.5"
              checked={has(row, p)}
              disabled={!editable}
              onCheckedChange={() => onToggle(row, p)}
            />
            <span className="min-w-0 text-[13px]">
              <span className="font-mono">{p}</span>
              {PRIVILEGE_HINT[p] && (
                <span className="block text-[11px] text-muted-foreground">{PRIVILEGE_HINT[p]}</span>
              )}
            </span>
          </label>
        ))}
      </div>
      {extra.length > 0 && (
        <div className="border-t px-4 py-2.5 text-xs">
          <span className="text-muted-foreground">Dynamic privileges: </span>
          <span className="font-mono break-words">{extra.join(', ')}</span>
          <span className="block text-[11px] text-muted-foreground">
            Change these with GRANT / REVOKE in the SQL editor.
          </span>
        </div>
      )}
    </div>
  );
}

function GrantTable({
  level,
  currentDb,
  rows,
  total,
  editable,
  has,
  changed,
  onToggle,
  onSetMany,
  onPreset,
}: {
  level: 'database' | 'table';
  currentDb: string;
  rows: GrantRow[];
  total: number;
  editable: boolean;
  has: (r: GrantRow, p: string) => boolean;
  changed: (r: GrantRow, p: string) => boolean;
  onToggle: (r: GrantRow, p: string) => void;
  onSetMany: (rows: GrantRow[], p: string, value: boolean) => void;
  onPreset?: (db: string) => void;
}) {
  const privileges = PRIVILEGES[level];
  const shown = rows.slice(0, ROW_CAP);
  return (
    <div>
      <div className="max-h-[32rem] overflow-auto">
        <table className="w-full text-[13px]">
          <thead className="sticky top-0 z-[1] border-b bg-grid-header text-[10px] text-muted-foreground">
            <tr>
              <th className="sticky left-0 bg-grid-header px-4 py-2 text-left text-[11px] font-medium">
                {level === 'database' ? 'Database' : 'Table'}
              </th>
              {privileges.map((p) => {
                const all = shown.length > 0 && shown.every((r) => has(r, p));
                return (
                  <th key={p} className="w-14 px-0.5 py-1.5 text-center align-bottom font-medium">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          disabled={!editable || !shown.length}
                          onClick={() => onSetMany(shown, p, !all)}
                          className="rounded px-1 py-0.5 font-mono leading-tight tracking-tight enabled:hover:bg-accent enabled:hover:text-foreground"
                        >
                          {SHORT[p] ?? p}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>
                        <span className="font-mono">{p}</span>: {PRIVILEGE_HINT[p]}
                        {editable && shown.length > 0 && (
                          <span className="block opacity-70">
                            Click to {all ? 'revoke from' : 'grant on'} every row shown
                          </span>
                        )}
                      </TooltipContent>
                    </Tooltip>
                  </th>
                );
              })}
              {onPreset && editable && <th className="w-12" />}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {shown.map((r) => (
              <tr key={rowId(r)} className="hover:bg-muted/30">
                <td className="sticky left-0 max-w-56 bg-background px-4 py-1.5">
                  <span className="block truncate font-mono" title={r.table ? `${r.db}.${r.table}` : (r.db ?? '')}>
                    {r.table ? (
                      <>
                        {r.db !== currentDb && <span className="text-muted-foreground">{r.db}.</span>}
                        {r.table}
                      </>
                    ) : (
                      r.db
                    )}
                  </span>
                </td>
                {privileges.map((p) => (
                  <td key={p} className={cn('px-0.5 py-1.5 text-center', changed(r, p) && 'bg-warning/10')}>
                    <span className="relative inline-flex">
                      <Checkbox
                        checked={has(r, p)}
                        disabled={!editable}
                        onCheckedChange={() => onToggle(r, p)}
                        aria-label={`${p} on ${r.table ?? r.db}`}
                      />
                    </span>
                  </td>
                ))}
                {onPreset && editable && (
                  <td className="px-2 py-1 text-right">
                    <Button
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground"
                      onClick={() => onPreset(r.db!)}
                      title="Pick a preset: read only, read and write, full control or none"
                    >
                      Preset…
                    </Button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            {total ? 'Nothing matches.' : level === 'database' ? 'No databases.' : `No tables in ${currentDb}.`}
          </p>
        )}
        {rows.length > ROW_CAP && (
          <p className="border-t px-4 py-2 text-xs text-muted-foreground">
            Showing {ROW_CAP} of {rows.length}. Filter to narrow the list, or grant on the whole database instead.
          </p>
        )}
      </div>
      {level === 'table' && (
        <p className="border-t px-4 py-1.5 text-[11px] text-muted-foreground">
          Tables of {currentDb}, plus tables elsewhere that already have a grant. Switch database to grant on others.
        </p>
      )}
    </div>
  );
}

/** The account's grants exactly as MySQL reports them, column and routine grants included. */
function ShowGrants({ detail }: { detail: UserDetail }) {
  const text = detail.grants.map((g) => `${g.replace(/;?$/, ';')}`).join('\n');
  return (
    <section className="overflow-hidden rounded-lg border">
      <div className="flex items-center gap-2 border-b bg-grid-header px-4 py-2">
        <h2 className="text-sm font-medium">SHOW GRANTS</h2>
        <span className="text-xs text-muted-foreground">Everything granted, including column and routine grants</span>
        <div className="flex-1" />
        <Button
          variant="ghost"
          size="xs"
          onClick={() => void navigator.clipboard.writeText(text).then(() => toast.success('Copied grants'))}
        >
          <Copy /> Copy
        </Button>
      </div>
      <pre className="max-h-72 overflow-auto px-4 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
        {text || '—'}
      </pre>
      {isSystemAccount(detail.summary) && (
        <p className="border-t px-4 py-1.5 text-[11px] text-muted-foreground">
          A built-in account MySQL uses internally; leave its grants alone.
        </p>
      )}
    </section>
  );
}
