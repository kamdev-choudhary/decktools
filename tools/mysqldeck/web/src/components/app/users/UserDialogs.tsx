import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Dices, Eye, EyeOff, X } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import {
  accountLabel,
  AUTH_PLUGINS,
  DATABASE_PRESETS,
  databasePresetSql,
  sameAccount,
  userActionSql,
  validateAccount,
  type Account,
  type DatabasePreset,
  type UserAction,
  type UserSummary,
  type UsersResponse,
} from '@shared/users';
import { api } from '@/api/client';
import { keys } from '@/api/hooks';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@deck/ui/components/alert-dialog';
import { Button } from '@deck/ui/components/button';
import { Checkbox } from '@deck/ui/components/checkbox';
import { Input } from '@deck/ui/components/input';
import { Combobox } from '@deck/ui/components/combobox';
import { errorMessage, Spinner } from '../feedback';
import { DialogShell, Field } from '../structure/StructureDialogs';

export const usersKey = (db: string) => [...keys.db(db), 'users'] as const;
const accountKey = (a: Account) => `${a.user}@${a.host}`;

/** Run a user action and refresh everything account-related. */
export function useUserAction(db: string, onDone?: (res: { user?: Account }, a: UserAction) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (a: UserAction) => api.userAction(db, a),
    onSuccess: (res, a) => {
      toast.success(res.message);
      void qc.invalidateQueries({ queryKey: usersKey(db) });
      void qc.invalidateQueries({ queryKey: [...keys.db(db), 'user'] });
      onDone?.(res, a);
    },
  });
}

const MASK = "'••••••••'";

/** The statements an action runs, with the password masked. */
export const previewUserAction = (a: UserAction): string[] =>
  userActionSql(a).map((s) => (s.password ? s.sql.replace(/\?;$/, `${MASK};`) : s.sql));

export function generatePassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function PasswordInput({
  id,
  value,
  onChange,
  autoFocus,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  autoFocus?: boolean;
}) {
  const [show, setShow] = useState(false);
  return (
    <div className="flex gap-1.5">
      <div className="relative min-w-0 flex-1">
        <Input
          id={id}
          type={show ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete="new-password"
          spellCheck={false}
          autoFocus={autoFocus}
          className="pr-9 font-mono"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground"
          aria-label={show ? 'Hide password' : 'Show password'}
          onClick={() => setShow((s) => !s)}
        >
          {show ? <EyeOff /> : <Eye />}
        </Button>
      </div>
      <Button
        type="button"
        variant="outline"
        size="icon"
        aria-label="Generate a password"
        title="Generate a strong password"
        onClick={() => {
          onChange(generatePassword());
          setShow(true);
        }}
      >
        <Dices />
      </Button>
    </div>
  );
}

const HOST_HINT = (
  <>
    Where it may connect from: <span className="font-mono">%</span> for anywhere,{' '}
    <span className="font-mono">localhost</span> for this machine only, or an address such as{' '}
    <span className="font-mono">10.0.%</span>.
  </>
);

/** Account chips with a picker to add more. */
function AccountPicker({
  value,
  onChange,
  options,
  placeholder,
}: {
  value: Account[];
  onChange: (v: Account[]) => void;
  options: UserSummary[];
  placeholder: string;
}) {
  const available = options.filter((o) => !value.some((v) => sameAccount(v, o)));
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {value.map((a) => (
        <span
          key={accountKey(a)}
          className="inline-flex h-7 items-center gap-1 rounded-md border pr-1 pl-2 font-mono text-xs"
        >
          {accountLabel(a)}
          <button
            type="button"
            className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={`Remove ${accountLabel(a)}`}
            onClick={() => onChange(value.filter((v) => !sameAccount(v, a)))}
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      <Combobox
        value={undefined}
        onChange={(k) => {
          const a = available.find((o) => accountKey(o) === k);
          if (a) onChange([...value, { user: a.user, host: a.host }]);
        }}
        options={available.map((o) => ({ value: accountKey(o), hint: o.isRole ? 'role' : 'user' }))}
        placeholder={placeholder}
        searchPlaceholder="Search…"
        mono
        className="h-7 w-48 text-xs"
      />
    </div>
  );
}

export function CreateUserDialog({
  db,
  data,
  onClose,
  onCreated,
}: {
  db: string;
  data: UsersResponse;
  onClose: () => void;
  onCreated: (a: Account) => void;
}) {
  const [role, setRole] = useState(false);
  const [user, setUser] = useState('');
  const [host, setHost] = useState('%');
  const [password, setPassword] = useState('');
  const [plugin, setPlugin] = useState('');
  const [roles, setRoles] = useState<Account[]>([]);
  const action = useUserAction(db, () => onCreated({ user: user.trim(), host: host.trim() }));

  const spec: UserAction = {
    action: 'create',
    user: user.trim(),
    host: host.trim(),
    password: role ? '' : password,
    plugin: role ? '' : plugin,
    role,
    roles: role ? [] : roles,
  };
  const errors = [validateAccount(spec)].filter((e): e is string => !!e);

  return (
    <DialogShell
      title={role ? 'New role' : 'New user'}
      description={
        role
          ? 'A role is a named bundle of privileges. Grant it to users so they get its privileges.'
          : 'An account that can log in. Accounts are server-wide; privileges can be limited to databases or tables.'
      }
      statements={user.trim() ? previewUserAction(spec) : []}
      errors={errors}
      error={action.error}
      pending={action.isPending}
      confirm={role ? 'Create role' : 'Create user'}
      onClose={onClose}
      onSubmit={() => action.mutate(spec)}
    >
      <div className="inline-flex rounded-md border p-0.5 text-xs" role="radiogroup" aria-label="Account type">
        {[false, true].map((r) => (
          <button
            key={String(r)}
            type="button"
            role="radio"
            aria-checked={role === r}
            onClick={() => setRole(r)}
            className={`rounded px-3 py-1 ${role === r ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground'}`}
          >
            {r ? 'Role' : 'User'}
          </button>
        ))}
      </div>
      <div className="grid gap-4 sm:grid-cols-[1fr_12rem]">
        <Field label="Name" htmlFor="user-name">
          <Input
            id="user-name"
            value={user}
            onChange={(e) => setUser(e.target.value)}
            autoFocus
            spellCheck={false}
            autoComplete="off"
            className="font-mono"
            placeholder={role ? 'app_read' : 'app_user'}
          />
        </Field>
        <Field label="Host" htmlFor="user-host">
          <Input
            id="user-host"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            className="font-mono"
          />
        </Field>
      </div>
      {!role && <p className="-mt-2 text-[11px] text-muted-foreground">{HOST_HINT}</p>}
      {!role && (
        <>
          <Field
            label="Password"
            htmlFor="user-pw"
            hint="Sent as a query parameter, so it doesn't appear in the statement text."
          >
            <PasswordInput id="user-pw" value={password} onChange={setPassword} />
          </Field>
          <Field label="Authentication plugin" hint="Leave as the server default unless an old client needs another.">
            <Combobox
              value={plugin || undefined}
              onChange={setPlugin}
              options={[{ value: '', label: 'Server default' }, ...AUTH_PLUGINS.map((p) => ({ value: p as string }))]}
              placeholder="Server default"
              mono
              className="w-full"
            />
          </Field>
          <Field label="Roles" hint="Granted and made active at login, so it gets their privileges.">
            <AccountPicker
              value={roles}
              onChange={setRoles}
              options={data.users.filter((u) => u.isRole)}
              placeholder="Add a role…"
            />
          </Field>
        </>
      )}
    </DialogShell>
  );
}

export function EditUserDialog({
  db,
  summary,
  current,
  onClose,
  onRenamed,
}: {
  db: string;
  summary: UserSummary;
  current: boolean;
  onClose: () => void;
  onRenamed: (a: Account) => void;
}) {
  const [user, setUser] = useState(summary.user);
  const [host, setHost] = useState(summary.host);
  const [locked, setLocked] = useState(summary.locked);
  const [expire, setExpire] = useState(false);
  const [maxConn, setMaxConn] = useState(String(summary.maxUserConnections));
  const action = useUserAction(db, (res) => {
    if (res.user && !sameAccount(res.user, summary)) onRenamed(res.user);
    onClose();
  });

  const max = maxConn === '' ? 0 : Number(maxConn);
  const update: UserAction = {
    action: 'update',
    user: summary.user,
    host: summary.host,
    newUser: user.trim() !== summary.user ? user.trim() : undefined,
    newHost: host.trim() !== summary.host ? host.trim() : undefined,
    locked: locked !== summary.locked ? locked : undefined,
    expirePassword: expire || undefined,
    maxUserConnections: max !== summary.maxUserConnections ? max : undefined,
  };
  const errors = [validateAccount({ user: user.trim(), host: host.trim() })].filter((e): e is string => !!e);

  return (
    <DialogShell
      title={summary.isRole ? 'Edit role' : 'Edit user'}
      description={<span className="font-mono text-foreground">{accountLabel(summary)}</span>}
      statements={previewUserAction(update)}
      errors={errors}
      error={action.error}
      pending={action.isPending}
      confirm="Save changes"
      onClose={onClose}
      onSubmit={() => action.mutate(update)}
    >
      <div className="grid gap-4 sm:grid-cols-[1fr_12rem]">
        <Field label="Name" htmlFor="user-name">
          <Input
            id="user-name"
            value={user}
            onChange={(e) => setUser(e.target.value)}
            disabled={current}
            spellCheck={false}
            autoComplete="off"
            className="font-mono"
          />
        </Field>
        <Field label="Host" htmlFor="user-host">
          <Input
            id="user-host"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            disabled={current}
            spellCheck={false}
            autoComplete="off"
            className="font-mono"
          />
        </Field>
      </div>
      <p className="-mt-2 text-[11px] text-muted-foreground">
        {current
          ? 'This is the account mysqldeck is connected as, so it can’t be renamed here.'
          : 'Renaming keeps the password and privileges (RENAME USER).'}
      </p>
      {!summary.isRole && (
        <>
          <div className="divide-y rounded-lg border">
            <label className={`flex items-start gap-3 px-3 py-2.5 ${current ? 'opacity-50' : 'cursor-pointer'}`}>
              <Checkbox
                className="mt-0.5"
                checked={locked}
                disabled={current}
                onCheckedChange={(v) => setLocked(v === true)}
              />
              <span className="text-sm">
                Account locked
                <span className="block text-xs text-muted-foreground">
                  New logins are refused; connected sessions stay connected.
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-3 px-3 py-2.5">
              <Checkbox className="mt-0.5" checked={expire} onCheckedChange={(v) => setExpire(v === true)} />
              <span className="text-sm">
                Expire the password now
                <span className="block text-xs text-muted-foreground">
                  The next login must set a new password before running anything.
                </span>
              </span>
            </label>
          </div>
          <Field label="Max connections" htmlFor="user-max" hint="0 means the server-wide limit applies.">
            <Input
              id="user-max"
              inputMode="numeric"
              value={maxConn}
              onChange={(e) => setMaxConn(e.target.value.replace(/\D/g, '').slice(0, 9))}
              className="w-40"
            />
          </Field>
        </>
      )}
    </DialogShell>
  );
}

export function PasswordDialog({ db, summary, onClose }: { db: string; summary: UserSummary; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const action = useUserAction(db, () => onClose());
  const update: UserAction = { action: 'update', user: summary.user, host: summary.host, password };

  return (
    <DialogShell
      title="Change password"
      description={
        <>
          For <span className="font-mono text-foreground">{accountLabel(summary)}</span>. Sessions that are already
          connected stay connected.
        </>
      }
      statements={previewUserAction(update)}
      errors={[]}
      error={action.error}
      pending={action.isPending}
      confirm={password ? 'Set password' : 'Remove password'}
      onClose={onClose}
      onSubmit={() => action.mutate(update)}
    >
      <Field
        label="New password"
        htmlFor="user-new-pw"
        hint={
          password
            ? 'Sent as a query parameter, so it doesn’t appear in the statement text or the general log.'
            : 'Empty removes the password: anyone who can reach the server from an allowed host can log in.'
        }
      >
        <PasswordInput id="user-new-pw" value={password} onChange={setPassword} autoFocus />
      </Field>
    </DialogShell>
  );
}

export function DropUserDialog({
  db,
  summary,
  members,
  onClose,
  onDropped,
}: {
  db: string;
  summary: UserSummary;
  members: Account[];
  onClose: () => void;
  onDropped: () => void;
}) {
  const action = useUserAction(db, () => onDropped());
  return (
    <AlertDialog open onOpenChange={(o) => !o && !action.isPending && onClose()}>
      <AlertDialogContent className="sm:max-w-lg">
        <AlertDialogHeader>
          <AlertDialogTitle>Drop {summary.isRole ? 'role' : 'user'}?</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="font-mono text-foreground">{accountLabel(summary)}</span> and all its privileges will be
            removed from the server.
            {!summary.isRole && ' Connected sessions stay open until they disconnect, then logins are refused.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {members.length > 0 && (
          <p className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs">
            It is granted to{' '}
            <span className="font-mono">
              {members
                .slice(0, 5)
                .map((m) => accountLabel(m))
                .join(', ')}
            </span>
            {members.length > 5 && ` and ${members.length - 5} more`}; they lose its privileges.
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          Views, routines, triggers and events defined by it keep working only if their SQL SECURITY is INVOKER.
        </p>
        {action.error && (
          <p className="max-h-32 overflow-auto font-mono text-xs whitespace-pre-wrap text-destructive">
            {errorMessage(action.error)}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={action.isPending}>Cancel</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={action.isPending}
            onClick={() => action.mutate({ action: 'drop', user: summary.user, host: summary.host })}
          >
            {action.isPending && <Spinner className="text-current" />}
            Drop {summary.isRole ? 'role' : 'user'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function DatabasePresetDialog({
  db,
  account,
  databases,
  initialDatabase,
  onClose,
}: {
  db: string;
  account: Account;
  databases: string[];
  initialDatabase?: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [target, setTarget] = useState(initialDatabase ?? db);
  const [preset, setPreset] = useState<DatabasePreset>('read');
  const m = useMutation({
    mutationFn: () => api.databasePreset(db, account, target, preset),
    onSuccess: (r) => {
      toast.success(r.message);
      void qc.invalidateQueries({ queryKey: [...keys.db(db), 'user'] });
      onClose();
    },
  });

  return (
    <DialogShell
      title="Set access to a database"
      description={
        <>
          Replace what <span className="font-mono text-foreground">{accountLabel(account)}</span> may do in every table,
          view and routine of a database, now and later.
        </>
      }
      statements={target ? databasePresetSql(account, target, preset) : []}
      errors={target ? [] : ['Choose a database.']}
      error={m.error}
      pending={m.isPending}
      confirm="Apply"
      onClose={onClose}
      onSubmit={() => m.mutate()}
    >
      <Field label="Database">
        <Combobox
          value={target}
          onChange={setTarget}
          options={databases.map((s) => ({ value: s }))}
          mono
          creatable
          className="w-full"
        />
      </Field>
      <div className="divide-y rounded-lg border" role="radiogroup" aria-label="Access">
        {DATABASE_PRESETS.map((p) => (
          <label key={p.value} className="flex cursor-pointer items-start gap-3 px-3 py-2.5">
            <input
              type="radio"
              name="preset"
              className="mt-1 accent-primary"
              checked={preset === p.value}
              onChange={() => setPreset(p.value)}
            />
            <span className="text-sm">
              {p.label}
              <span className="block text-xs text-muted-foreground">{p.hint}</span>
            </span>
          </label>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        Database-level privileges cover tables created later too. Table and column grants are left as they are.
      </p>
    </DialogShell>
  );
}
