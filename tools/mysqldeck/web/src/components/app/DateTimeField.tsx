import { CalendarDays, Clock } from 'lucide-react';
import { useState } from 'react';
import type { Column } from '@shared/types';
import { Button } from '@deck/ui/components/button';
import { Calendar } from '@deck/ui/components/calendar';
import { Input } from '@deck/ui/components/input';
import { Popover, PopoverContent, PopoverTrigger } from '@deck/ui/components/popover';
import { cn } from '@deck/ui/lib/utils';

export type DateTimeMode = 'date' | 'datetime' | 'time';

/**
 * A MySQL date/time literal split into wall-clock parts. We never convert
 * through a JS Date, so the value's precision survives untouched: picking a
 * day only replaces the date part, and so on. (MySQL values carry no zone:
 * DATETIME is stored as given, TIMESTAMP in the session time zone.)
 */
interface Parts {
  date: string | null; // YYYY-MM-DD
  time: string | null; // HH:MM:SS
  frac: string; // ".123" or ""
}

const LITERAL = /^(\d{4}-\d{2}-\d{2})?(?:[ T]?(-?\d{2,3}:\d{2}(?::\d{2})?)(\.\d+)?)?$/;

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function parse(value: string): Parts | null {
  const m = LITERAL.exec(value.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const time = m[2] ? (/^-?\d+:\d{2}$/.test(m[2]) ? `${m[2]}:00` : m[2]) : null;
  return { date: m[1] ?? null, time, frac: m[3] ?? '' };
}

/** Fractional-second digits the column keeps: datetime(3) → 3, datetime → 0. */
const fsp = (col: Column) => Number(/\((\d)\)/.exec(col.type)?.[1] ?? 0);

function format(mode: DateTimeMode, p: Parts): string {
  const time = p.time ?? '00:00:00';
  if (mode === 'date') return p.date ?? '';
  if (mode === 'time') return `${time}${p.frac}`;
  return `${p.date ?? todayString()} ${time}${p.frac}`;
}

function todayString(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function nowParts(col: Column): Parts {
  const d = new Date();
  const digits = fsp(col);
  return {
    date: todayString(d),
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    // Only as many digits as the column stores; MySQL would round the rest away (possibly up a second).
    frac: digits ? `.${pad(d.getMilliseconds(), 3).padEnd(6, '0').slice(0, digits)}` : '',
  };
}

/** "YYYY-MM-DD" → a local Date at midnight (for the calendar), without timezone shifts. */
function toCalendarDate(date: string | null): Date | undefined {
  if (!date) return undefined;
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y!, m! - 1, d!);
}

interface DateTimeFieldProps {
  id: string;
  column: Column;
  mode: DateTimeMode;
  value: string;
  disabled: boolean;
  placeholder: string;
  className?: string;
  onChange: (text: string) => void;
}

/** Free-text date/time input with a calendar + time picker beside it. */
export function DateTimeField({
  id,
  column,
  mode,
  value,
  disabled,
  placeholder,
  className,
  onChange,
}: DateTimeFieldProps) {
  const [open, setOpen] = useState(false);
  const parts = parse(value);
  const invalid = value.trim() !== '' && !parts;
  const base: Parts = parts ?? { date: null, time: null, frac: '' };
  const selected = toCalendarDate(base.date);

  const set = (patch: Partial<Parts>) => onChange(format(mode, { ...base, ...patch }));

  const hint = mode === 'date' ? 'YYYY-MM-DD' : mode === 'time' ? 'HH:MM:SS' : 'YYYY-MM-DD HH:MM:SS';

  return (
    <div className="flex gap-2">
      <Input
        id={id}
        data-field={column.name}
        value={value}
        disabled={disabled}
        spellCheck={false}
        placeholder={placeholder || hint}
        aria-invalid={invalid}
        onChange={(e) => onChange(e.target.value)}
        className={cn('font-mono text-[13px]', className)}
      />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-9 shrink-0"
            disabled={disabled}
            aria-label={mode === 'time' ? 'Pick a time' : 'Pick a date'}
          >
            {mode === 'time' ? <Clock /> : <CalendarDays />}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-auto p-0">
          {invalid && (
            <p className="border-b px-3 py-2 text-xs text-destructive">
              Couldn't read the current value; picking will replace it.
            </p>
          )}
          {mode !== 'time' && (
            <Calendar
              mode="single"
              selected={selected}
              defaultMonth={selected}
              captionLayout="dropdown"
              startMonth={new Date(1900, 0)}
              endMonth={new Date(2100, 11)}
              onSelect={(d) => d && set({ date: todayString(d) })}
            />
          )}
          {mode !== 'date' && (
            <div className="flex items-center gap-2 border-t p-3">
              <Clock className="size-4 text-muted-foreground" />
              <Input
                type="time"
                step={1}
                aria-label="Time"
                value={base.time ?? ''}
                onChange={(e) => {
                  const t = e.target.value;
                  if (t) set({ time: t.length === 5 ? `${t}:00` : t });
                }}
                className="h-8 flex-1 font-mono text-[13px] [&::-webkit-calendar-picker-indicator]:hidden"
              />
            </div>
          )}
          <div className="flex items-center justify-between gap-2 border-t p-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => onChange(format(mode, nowParts(column)))}>
              {mode === 'date' ? 'Today' : 'Now'}
            </Button>
            <div className="flex gap-1">
              <Button type="button" variant="ghost" size="sm" onClick={() => onChange('')}>
                Clear
              </Button>
              <Button type="button" size="sm" onClick={() => setOpen(false)}>
                Done
              </Button>
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
