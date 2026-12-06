import { useQuery } from '@tanstack/react-query';
import { useInfo } from '@/api/hooks';
import { openInSqlEditor } from '@/lib/sql-draft';
import { CalendarClock, ChevronRight, Plus, SquareFunction, SquareTerminal, Zap, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import type { ObjectKind } from '@shared/types';
import { api } from '@/api/client';
import { keys } from '@/api/hooks';
import { objectHref, type Route } from '@/lib/router';
import { cn } from '@deck/ui/lib/utils';
import { TruncatedText } from '@deck/ui/components/truncated-text';

interface Item {
  name: string;
  label: string;
  hint: string;
  muted?: boolean;
}

const SECTIONS: { kind: ObjectKind; title: string; icon: LucideIcon }[] = [
  { kind: 'function', title: 'Functions', icon: SquareFunction },
  { kind: 'procedure', title: 'Procedures', icon: SquareTerminal },
  { kind: 'trigger', title: 'Triggers', icon: Zap },
  { kind: 'event', title: 'Events', icon: CalendarClock },
];

/** Functions, procedures, triggers and events under the table list. Collapsed until opened or searched. */
export function ObjectsNav({ db, filter, route }: { db: string; filter: string; route: Route }) {
  const objects = useQuery({ queryKey: [...keys.db(db), 'objects'], queryFn: () => api.objects(db) });
  const [open, setOpen] = useState<Set<ObjectKind>>(() =>
    route.view === 'object' ? new Set([route.kind]) : new Set(),
  );
  const readonly = useInfo(db).data?.readonly ?? true;
  const o = objects.data;
  if (!o) return null;

  const needle = filter.trim().toLowerCase();
  const items: Record<ObjectKind, Item[]> = {
    function: o.functions.map((f) => ({
      name: f.name,
      label: f.name,
      hint: `${f.name}(${f.params})${f.returns ? ` → ${f.returns}` : ''}`,
    })),
    procedure: o.procedures.map((p) => ({ name: p.name, label: p.name, hint: `CALL ${p.name}(${p.params})` })),
    trigger: o.triggers.map((t) => ({ name: t.name, label: t.name, hint: `${t.timing} on ${t.table}` })),
    event: o.events.map((e) => ({
      name: e.name,
      label: e.name,
      hint: `${e.schedule}${e.enabled ? '' : ' · disabled'}`,
      muted: !e.enabled,
    })),
  };
  const activeName = route.view === 'object' ? route.name : null;

  return (
    <div className="mt-4 border-t pt-3">
      {SECTIONS.map(({ kind, title, icon: Icon }) => {
        const list = needle
          ? items[kind].filter((i) => `${i.label} ${i.hint}`.toLowerCase().includes(needle))
          : items[kind];
        if (needle && !list.length) return null;
        const expanded = !!needle || open.has(kind);
        return (
          <div key={kind} className="group/sec relative mt-1">
            {!readonly && (
              <button
                type="button"
                aria-label={`New ${kind}`}
                title={`New ${kind} (opens a template in the SQL editor)`}
                onClick={() => openInSqlEditor(db, TEMPLATES[kind])}
                className="absolute top-1 right-8 z-10 rounded p-0.5 text-muted-foreground opacity-0 group-hover/sec:opacity-100 hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100"
              >
                <Plus className="size-3.5" />
              </button>
            )}
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() =>
                setOpen((p) => {
                  const n = new Set(p);
                  if (n.has(kind)) n.delete(kind);
                  else n.add(kind);
                  return n;
                })
              }
              className="flex h-7 w-full items-center gap-1 rounded-md px-1 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <ChevronRight className={cn('size-3.5 transition-transform', expanded && 'rotate-90')} />
              <span className="flex-1 text-left">{title}</span>
              <span className="tabular-nums">{items[kind].length}</span>
            </button>
            {expanded && (
              <div className="mt-0.5 space-y-px">
                {!list.length && <p className="py-1.5 pl-6 text-xs text-muted-foreground">None</p>}
                {list.map((i) => (
                  <a
                    key={i.name}
                    href={objectHref(db, kind, i.name)}
                    aria-current={
                      route.view === 'object' && route.kind === kind && activeName === i.name ? 'page' : undefined
                    }
                    className={cn(
                      'flex h-8 min-w-0 items-center gap-2 rounded-md pr-2 pl-6 text-[13px] text-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-foreground',
                      route.view === 'object' &&
                        route.kind === kind &&
                        activeName === i.name &&
                        'bg-sidebar-accent font-medium text-foreground',
                      i.muted && 'opacity-60',
                    )}
                  >
                    <Icon className="size-4 shrink-0 opacity-70" />
                    <TruncatedText text={i.label} side="right" tooltip={<span className="font-mono">{i.hint}</span>} />
                  </a>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Starting points for the SQL editor, which understands DELIMITER. */
const TEMPLATES: Record<ObjectKind, string> = {
  function: `DELIMITER ;;
CREATE FUNCTION my_function(arg INT)
RETURNS INT
DETERMINISTIC
BEGIN
  RETURN arg * 2;
END;;
DELIMITER ;
`,
  procedure: `DELIMITER ;;
CREATE PROCEDURE my_procedure(IN arg INT)
BEGIN
  SELECT arg;
END;;
DELIMITER ;
`,
  trigger: `DELIMITER ;;
CREATE TRIGGER my_table_before_insert
BEFORE INSERT ON my_table
FOR EACH ROW
BEGIN
  SET NEW.created_at = COALESCE(NEW.created_at, NOW());
END;;
DELIMITER ;
`,
  event: `CREATE EVENT my_event
ON SCHEDULE EVERY 1 DAY
DO
  DELETE FROM my_table WHERE created_at < NOW() - INTERVAL 30 DAY;
`,
};
