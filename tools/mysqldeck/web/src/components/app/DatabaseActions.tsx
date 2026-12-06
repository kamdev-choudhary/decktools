import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Database, MoreHorizontal, Plus, Table2, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { keys, useDatabases, useInfo } from '@/api/hooks';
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@deck/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@deck/ui/components/dropdown-menu';
import { Input } from '@deck/ui/components/input';
import { Label } from '@deck/ui/components/label';
import { dbHref, navigate } from '@/lib/router';
import { Combobox } from '@deck/ui/components/combobox';
import { CreateTableDialog } from './CreateTableDialog';
import { errorMessage, Spinner } from './feedback';

const NAME_OK = (s: string) => s.trim().length > 0 && s.trim().length <= 64 && !/[/\\.]|\s$/.test(s.trim());

/** Create an empty database with a chosen default collation. */
export function CreateDatabaseDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const databases = useDatabases();
  const def = databases.data?.default;
  const catalog = useQuery({
    queryKey: [...keys.db(def ?? ''), 'catalog'],
    queryFn: () => api.catalog(def!),
    enabled: !!def,
  });
  const [name, setName] = useState('');
  const [collation, setCollation] = useState('');

  const create = useMutation({
    mutationFn: () =>
      api.createDatabase({
        name: name.trim(),
        collation: collation || undefined,
        charset: collation ? collation.split('_')[0] : undefined,
      }),
    onSuccess: async (res) => {
      toast.success(res.message);
      await qc.invalidateQueries({ queryKey: keys.databases });
      navigate(dbHref(name.trim()));
      onClose();
    },
  });

  return (
    <Dialog open onOpenChange={(o) => !o && !create.isPending && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (NAME_OK(name)) create.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>New database</DialogTitle>
            <DialogDescription>Created on the same server. You can import a dump into it afterwards.</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="db-name">Name</Label>
            <Input
              id="db-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. app_staging"
              autoFocus
              spellCheck={false}
              autoComplete="off"
              className="font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <Label>Collation</Label>
            <Combobox
              value={collation || undefined}
              onChange={setCollation}
              options={[
                { value: '', label: `Server default${catalog.data ? ` (${catalog.data.defaultCollation})` : ''}` },
                ...(catalog.data?.collations ?? []).map((c) => ({ value: c })),
              ]}
              placeholder={`Server default${catalog.data ? ` (${catalog.data.defaultCollation})` : ''}`}
              searchPlaceholder="Search collations…"
              mono
              className="h-9 w-full text-sm"
              aria-label="Collation"
            />
            <p className="text-xs text-muted-foreground">
              How text is compared and sorted. utf8mb4_0900_ai_ci ignores case and accents; *_bin compares bytes.
            </p>
          </div>
          {create.isError && <p className="text-sm text-destructive">{errorMessage(create.error)}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={create.isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={!NAME_OK(name) || create.isPending}>
              {create.isPending && <Spinner className="text-current" />}
              Create database
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DropDatabaseDialog({ db, fallback, onClose }: { db: string; fallback: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [typed, setTyped] = useState('');
  const drop = useMutation({
    mutationFn: () => api.dropDatabase(db),
    onSuccess: async (res) => {
      toast.success(res.message);
      navigate(dbHref(fallback), true);
      qc.removeQueries({ queryKey: keys.db(db) });
      await qc.invalidateQueries({ queryKey: keys.databases });
      onClose();
    },
  });
  return (
    <AlertDialog open onOpenChange={(o) => !o && !drop.isPending && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Drop database?</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="font-mono text-foreground">{db}</span> and every table, view and row in it will be
            permanently deleted. This can't be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="confirm-db-drop" className="text-xs text-muted-foreground">
              Type <span className="font-mono text-foreground">{db}</span> to confirm
            </Label>
            <Input
              id="confirm-db-drop"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoFocus
              spellCheck={false}
              autoComplete="off"
              className="font-mono"
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Routines, triggers and events in it go too. If another session has an open transaction on one of its tables,
            the drop waits for it to finish.
          </p>
          {drop.isError && <p className="text-sm text-destructive">{errorMessage(drop.error)}</p>}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={drop.isPending}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={typed !== db || drop.isPending} onClick={() => drop.mutate()}>
            {drop.isPending && <Spinner className="text-current" />}
            Drop database
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

type DbDialog = 'new-table' | 'new-db' | 'drop' | null;

/** ⋯ menu for the current database: new table, new / drop database. */
export function DatabaseActionsMenu({ db }: { db: string }) {
  const info = useInfo(db);
  const databases = useDatabases();
  const [dialog, setDialog] = useState<DbDialog>(null);
  const readonly = info.data?.readonly ?? false;
  const def = databases.data?.default ?? '';
  const isDefault = db === def;
  const defaultNote = 'mysqldeck connects through this database, so it can’t be dropped here';

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon-sm" aria-label="Database actions">
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuLabel className="truncate font-mono text-xs font-normal text-muted-foreground" title={db}>
            {db}
          </DropdownMenuLabel>
          <DropdownMenuItem
            onSelect={() => void navigator.clipboard.writeText(db).then(() => toast.success('Copied database name'))}
          >
            <Copy /> Copy name
          </DropdownMenuItem>
          {!readonly && (
            <>
              <DropdownMenuItem onSelect={() => setDialog('new-table')}>
                <Table2 /> New table…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setDialog('new-db')}>
                <Plus /> New database…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={isDefault}
                title={isDefault ? defaultNote : undefined}
                onSelect={() => setDialog('drop')}
              >
                <Trash2 /> Drop database…
              </DropdownMenuItem>
              {isDefault && (
                <p className="flex gap-1.5 px-2 py-1.5 text-[11px] leading-snug text-muted-foreground">
                  <Database className="mt-px size-3 shrink-0" />
                  This is mysqldeck’s default database, so it can’t be dropped from here.
                </p>
              )}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      {dialog === 'new-table' && <CreateTableDialog db={db} onClose={() => setDialog(null)} />}
      {dialog === 'new-db' && <CreateDatabaseDialog onClose={() => setDialog(null)} />}
      {dialog === 'drop' && <DropDatabaseDialog db={db} fallback={def} onClose={() => setDialog(null)} />}
    </>
  );
}
