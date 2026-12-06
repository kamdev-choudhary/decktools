import { useQuery } from '@tanstack/react-query';
import { Plus, Search, UsersRound } from 'lucide-react';
import { useMemo, useState } from 'react';
import { accountLabel, sameAccount, type UserSummary } from '@shared/users';
import { api } from '@/api/client';
import { CenteredSpinner, ErrorAlert } from '@/components/app/feedback';
import { CreateUserDialog, usersKey } from '@/components/app/users/UserDialogs';
import { Badge } from '@deck/ui/components/badge';
import { Button } from '@deck/ui/components/button';
import { Checkbox } from '@deck/ui/components/checkbox';
import { Input } from '@deck/ui/components/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@deck/ui/components/tooltip';
import { navigate, userHref } from '@/lib/router';

/** Short labels for the attributes worth calling out in the list. */
export function userBadges(u: UserSummary): { label: string; tone?: 'warning' | 'danger' }[] {
  const out: { label: string; tone?: 'warning' | 'danger' }[] = [];
  if (u.superuser) out.push({ label: 'superuser', tone: 'warning' });
  if (!u.isRole && u.locked) out.push({ label: 'locked' });
  if (u.passwordExpired) out.push({ label: 'password expired', tone: 'danger' });
  if (!u.isRole && !u.locked && !u.hasPassword) out.push({ label: 'no password', tone: 'warning' });
  if (u.host === '%' && !u.isRole) out.push({ label: 'any host' });
  return out;
}

export const badgeClass = (tone?: 'warning' | 'danger') =>
  tone === 'warning'
    ? 'border-warning/40 text-warning'
    : tone === 'danger'
      ? 'border-destructive/40 text-destructive'
      : 'text-muted-foreground';

export function UsersView({ db, readonly }: { db: string; readonly: boolean }) {
  const q = useQuery({ queryKey: usersKey(db), queryFn: () => api.users(db) });
  const [filter, setFilter] = useState('');
  const [showSystem, setShowSystem] = useState(false);
  const [creating, setCreating] = useState(false);

  const users = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return (q.data?.users ?? []).filter(
      (u) => (showSystem || !u.isSystem) && (!needle || accountLabel(u).toLowerCase().includes(needle)),
    );
  }, [q.data, filter, showSystem]);

  if (q.isPending) return <CenteredSpinner />;
  if (q.isError) return <ErrorAlert error={q.error} className="m-6 w-auto" />;
  const { current, canManage, status } = q.data;
  const all = q.data.users.filter((u) => !u.isSystem);
  const logins = all.filter((u) => !u.isRole).length;
  const roles = all.length - logins;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto w-full max-w-6xl space-y-5 px-4 py-6 md:px-6">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-xl font-semibold tracking-tight">Users</h1>
            <p className="text-sm text-muted-foreground">
              {logins} user{logins === 1 ? '' : 's'} and {roles} role{roles === 1 ? '' : 's'} on this server. An account
              is a name and the host it connects from; privileges can be server-wide or per database and table.
            </p>
          </div>
          {!readonly && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span>
                  <Button size="sm" disabled={!canManage} onClick={() => setCreating(true)}>
                    <Plus /> New user or role
                  </Button>
                </span>
              </TooltipTrigger>
              {!canManage && (
                <TooltipContent>
                  {accountLabel(current)} needs the CREATE USER privilege to add accounts.
                </TooltipContent>
              )}
            </Tooltip>
          )}
        </header>

        {status === 'limited' && (
          <p className="rounded-lg border border-warning/40 bg-warning/5 px-4 py-3 text-sm">
            {accountLabel(current)} can’t read the <span className="font-mono">mysql</span> system database, so only its
            own account is shown.
          </p>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative w-full max-w-xs">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Search accounts…"
              className="h-8 pl-8 text-[13px]"
              spellCheck={false}
            />
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={showSystem} onCheckedChange={(v) => setShowSystem(v === true)} />
            Show built-in accounts (mysql.*)
          </label>
        </div>

        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[46rem] text-sm">
            <thead className="border-b bg-grid-header text-xs text-muted-foreground">
              <tr className="text-left">
                <th className="px-4 py-2 font-medium">Account</th>
                <th className="px-3 py-2 font-medium">Type</th>
                <th className="px-3 py-2 font-medium">Attributes</th>
                <th className="px-3 py-2 font-medium">Roles</th>
                <th className="px-4 py-2 text-right font-medium">Password changed</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {users.map((u) => (
                <tr
                  key={accountLabel(u)}
                  className="cursor-pointer hover:bg-muted/40"
                  onClick={(e) => {
                    if (!(e.target as HTMLElement).closest('a')) navigate(userHref(db, u));
                  }}
                >
                  <td className="max-w-72 px-4 py-2.5">
                    <a href={userHref(db, u)} className="font-mono break-all hover:underline">
                      <span className="font-medium">{u.user || '(anonymous)'}</span>
                      <span className="text-muted-foreground">@{u.host}</span>
                    </a>
                    {sameAccount(u, current) && (
                      <Badge variant="outline" className="ml-2 align-middle">
                        you
                      </Badge>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-xs text-muted-foreground">
                    {u.isSystem ? 'built-in' : u.isRole ? 'role' : 'user'}
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex flex-wrap gap-1">
                      {userBadges(u).map((b) => (
                        <Badge key={b.label} variant="outline" className={badgeClass(b.tone)}>
                          {b.label}
                        </Badge>
                      ))}
                    </div>
                  </td>
                  <td className="max-w-56 px-3 py-2.5 font-mono text-xs text-muted-foreground">
                    <span className="line-clamp-2 break-all">{u.memberOf.map(accountLabel).join(', ') || '—'}</span>
                  </td>
                  <td className="px-4 py-2.5 text-right text-xs text-muted-foreground tabular-nums">
                    {u.isRole ? '—' : (u.passwordLastChanged?.slice(0, 10) ?? '—')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!users.length && (
            <div className="flex flex-col items-center gap-2 p-10 text-center text-sm text-muted-foreground">
              <UsersRound className="size-5" />
              {filter ? 'No accounts match your search.' : 'No accounts.'}
            </div>
          )}
        </div>
      </div>

      {creating && (
        <CreateUserDialog
          db={db}
          data={q.data}
          onClose={() => setCreating(false)}
          onCreated={(a) => navigate(userHref(db, a))}
        />
      )}
    </div>
  );
}
