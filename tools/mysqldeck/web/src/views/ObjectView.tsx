import { MySQL, sql as sqlLanguage } from '@codemirror/lang-sql';
import { Prec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import CodeMirror from '@uiw/react-codemirror';
import {
  CalendarClock,
  Copy,
  Power,
  PowerOff,
  Save,
  SquareFunction,
  SquareTerminal,
  Trash2,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { ObjectAction, ObjectKind } from '@shared/types';
import { api } from '@/api/client';
import { keys } from '@/api/hooks';
import { CenteredSpinner, ErrorAlert, errorMessage, Kbd, Spinner } from '@/components/app/feedback';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@deck/ui/components/alert-dialog';
import { Badge } from '@deck/ui/components/badge';
import { Button } from '@deck/ui/components/button';
import { dbHref, navigate, objectHref } from '@/lib/router';
import { sqlThemeDark, sqlThemeLight } from '@/lib/sql-theme';
import { openInSqlEditor } from '@/lib/sql-draft';
import { useTheme } from '@deck/ui/components/theme-provider';

const KIND: Record<ObjectKind, { label: string; icon: LucideIcon }> = {
  function: { label: 'Function', icon: SquareFunction },
  procedure: { label: 'Procedure', icon: SquareTerminal },
  trigger: { label: 'Trigger', icon: Zap },
  event: { label: 'Event', icon: CalendarClock },
};

/** The SQL editor needs DELIMITER around a body with semicolons in it. */
const forEditor = (definition: string) =>
  /;/.test(definition) ? `DELIMITER ;;\n${definition.trimEnd()};;\nDELIMITER ;\n` : `${definition.trimEnd()};\n`;

export function ObjectView({
  db,
  kind,
  name,
  readonly,
}: {
  db: string;
  kind: ObjectKind;
  name: string;
  readonly: boolean;
}) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: [...keys.db(db), 'object', kind, name],
    queryFn: () => api.object(db, kind, name),
    retry: false,
  });
  const [dropping, setDropping] = useState(false);

  const act = useMutation({
    mutationFn: (a: ObjectAction) => api.objectAction(db, a),
    onSuccess: (r, a) => {
      toast.success(r.message);
      void qc.invalidateQueries({ queryKey: keys.db(db) });
      setDropping(false);
      if (a.action === 'drop') navigate(dbHref(db), true);
      // Saving a definition with a different name creates the object under that name.
      else if (a.action === 'replace' && r.name && r.name !== a.name) navigate(objectHref(db, a.kind, r.name), true);
    },
    onError: (e) => toast.error('That didn’t work', { description: errorMessage(e) }),
  });

  if (q.isPending) return <CenteredSpinner />;
  if (q.isError) return <ErrorAlert error={q.error} className="m-6 w-auto" />;
  const d = q.data;
  const { label, icon: Icon } = KIND[kind];

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto w-full max-w-6xl space-y-6 px-4 py-6 md:px-6">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Icon className="size-3.5" /> {label}
              {d.schema && <span className="font-mono">· {d.schema}</span>}
              {kind === 'event' && d.enabled === false && <Badge variant="outline">disabled</Badge>}
            </div>
            <h1 className="font-mono text-xl font-semibold break-all">{d.title}</h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void navigator.clipboard.writeText(d.definition).then(() => toast.success('Copied definition'))
              }
            >
              <Copy /> Copy SQL
            </Button>
            <Button variant="outline" size="sm" onClick={() => openInSqlEditor(db, forEditor(d.definition))}>
              <SquareTerminal /> Open in SQL editor
            </Button>
            {!readonly && kind === 'event' && (
              <Button
                variant="outline"
                size="sm"
                disabled={act.isPending}
                onClick={() => act.mutate({ kind: 'event', name, action: d.enabled ? 'disable' : 'enable' })}
              >
                {d.enabled ? (
                  <>
                    <PowerOff /> Disable
                  </>
                ) : (
                  <>
                    <Power /> Enable
                  </>
                )}
              </Button>
            )}
            {!readonly && (
              <Button
                variant="outline"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={() => setDropping(true)}
              >
                <Trash2 /> Drop
              </Button>
            )}
          </div>
        </header>

        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
          <div className="min-w-0 space-y-6">
            <DefinitionEditor
              key={`${kind}:${name}:${d.definition}`}
              title="Definition"
              hint="Saving drops the old definition and creates this one; if that fails, the old one is put back."
              initial={d.definition}
              editable={!readonly && d.editable}
              saving={act.isPending}
              onSave={(sql) => act.mutate({ kind, name, action: 'replace', sql })}
            />
          </div>
          <dl className="h-fit divide-y overflow-hidden rounded-lg border text-sm">
            {d.properties.map(([k, v]) => (
              <div key={k} className="px-4 py-2.5">
                <dt className="text-xs text-muted-foreground">{k}</dt>
                <dd className="mt-0.5 font-mono text-[13px] break-words">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>

      {dropping && (
        <AlertDialog open onOpenChange={(o) => !o && !act.isPending && setDropping(false)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Drop this {label.toLowerCase()}?</AlertDialogTitle>
              <AlertDialogDescription>
                <span className="font-mono break-all text-foreground">{d.title}</span> will be permanently removed.
                {kind === 'function' && ' Views, triggers and routines that call it will fail until it is recreated.'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={act.isPending}>Cancel</AlertDialogCancel>
              <Button
                variant="destructive"
                disabled={act.isPending}
                onClick={() => act.mutate({ kind, name, action: 'drop' })}
              >
                {act.isPending && <Spinner className="text-current" />}
                Drop
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}

function DefinitionEditor({
  title,
  initial,
  editable,
  saving,
  onSave,
  hint,
}: {
  title: string;
  hint?: string;
  initial: string;
  editable: boolean;
  saving: boolean;
  onSave: (sql: string) => void;
}) {
  const { resolved } = useTheme();
  const [text, setText] = useState(initial);
  const dirty = text !== initial;
  // The keymap is created once; route it through a ref so it sees fresh state.
  const saveRef = useRef(() => {});
  useLayoutEffect(() => {
    saveRef.current = () => {
      if (editable && dirty && !saving) onSave(text);
    };
  });
  const extensions = useMemo(
    () => [
      sqlLanguage({ dialect: MySQL }),
      EditorView.lineWrapping,
      // Key handlers run on key presses, after render, so reading the ref here is safe.
      /* oxlint-disable react/refs */
      Prec.highest(
        keymap.of([
          { key: 'Mod-s', run: () => (saveRef.current(), true) },
          { key: 'Mod-Enter', run: () => (saveRef.current(), true) },
        ]),
      ),
      /* oxlint-enable react/refs */
    ],
    [],
  );
  return (
    <section className="overflow-hidden rounded-lg border">
      <div className="flex flex-wrap items-center gap-2 border-b bg-grid-header px-4 py-2 text-xs">
        <span className="min-w-0 truncate font-medium">{title}</span>
        {hint && editable && <span className="hidden truncate text-muted-foreground lg:inline">{hint}</span>}
        {!editable && <Badge variant="outline">read-only</Badge>}
        <div className="flex-1" />
        {editable && dirty && <span className="text-warning">Unsaved changes</span>}
        {editable && (
          <>
            <Button variant="ghost" size="xs" disabled={!dirty || saving} onClick={() => setText(initial)}>
              Revert
            </Button>
            <Button size="xs" disabled={!dirty || saving} onClick={() => saveRef.current()}>
              {saving ? <Spinner className="text-current" /> : <Save />}
              Save
              <span className="hidden opacity-60 sm:inline">
                <Kbd>⌘S</Kbd>
              </span>
            </Button>
          </>
        )}
      </div>
      <div className="sql-editor max-h-[65vh] overflow-auto">
        <CodeMirror
          value={text}
          onChange={setText}
          editable={editable}
          readOnly={!editable}
          theme={resolved === 'dark' ? sqlThemeDark : sqlThemeLight}
          extensions={extensions}
          basicSetup={{ foldGutter: false, highlightActiveLine: editable }}
        />
      </div>
    </section>
  );
}
