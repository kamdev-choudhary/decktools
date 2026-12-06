import { Braces, Shuffle } from 'lucide-react';
import { useState } from 'react';
import type { Column } from '@shared/types';
import { Button } from '@deck/ui/components/button';
import { Input } from '@deck/ui/components/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@deck/ui/components/select';
import { Textarea } from '@deck/ui/components/textarea';
import { cn } from '@deck/ui/lib/utils';
import { generateUuid, preferredUuidVersion } from '@/lib/uuid';
import { DateTimeField } from './DateTimeField';
import { FkField, type FkTarget } from './ForeignKey';

export type FieldKind =
  'boolean' | 'enum' | 'date' | 'datetime' | 'time' | 'uuid' | 'number' | 'json' | 'line' | 'text';

/** Decide which editor a column gets, from its MySQL type. */
export function fieldKind(col: Column): FieldKind {
  const t = col.typeName;
  if (col.category === 'E' && col.enumValues?.length) return 'enum';
  // MySQL's BOOLEAN is tinyint(1).
  if (col.type.startsWith('tinyint(1)')) return 'boolean';
  if (t === 'date') return 'date';
  if (t === 'datetime' || t === 'timestamp') return 'datetime';
  if (t === 'time') return 'time';
  if (t === 'json') return 'json';
  if (col.category === 'N' || t === 'year') return 'number';
  // A UUID stored as text: char(36) named or defaulted like one.
  if (col.type.startsWith('char(36)') && (/uuid/i.test(col.name) || /uuid\(\)/i.test(col.default ?? ''))) return 'uuid';
  if (t === 'varchar' || t === 'char' || col.category === 'T' || col.category === 'B') return 'line';
  return 'text';
}

function jsonError(text: string): string | null {
  if (!text.trim()) return null;
  try {
    JSON.parse(text);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

interface FieldInputProps {
  id: string;
  column: Column;
  db: string;
  /** Set when the column is a single-column foreign key. */
  fk?: FkTarget;
  value: string;
  disabled: boolean;
  placeholder: string;
  changed: boolean;
  onChange: (text: string) => void;
}

/** A type-appropriate editor for one column value. Values stay MySQL text literals. */
export function FieldInput({ id, column, db, fk, value, disabled, placeholder, changed, onChange }: FieldInputProps) {
  // Single-line fields fall back to a textarea for unusually long or multi-line values.
  // Decided once from the initial value, so typing past the limit doesn't swap
  // the element (and steal focus) mid-edit.
  const [startsLong] = useState(() => value.length > 60 || value.includes('\n'));
  // Match the UUID version already in use (decided from the initial value / column default).
  const [uuidVer] = useState(() => preferredUuidVersion(value, column.default));
  const baseKind = fieldKind(column);
  const kind: FieldKind = baseKind === 'line' && startsLong ? 'text' : baseKind;
  const ring = changed && 'border-warning/60 focus-visible:border-warning';
  const common = { id, 'data-field': column.name, disabled, spellCheck: false } as const;

  // Foreign keys get a picker over the referenced table (booleans/enums keep their own UI).
  if (fk && kind !== 'boolean' && kind !== 'enum') {
    return (
      <FkField
        id={id}
        column={column}
        db={db}
        fk={fk}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        className={ring || undefined}
        onChange={onChange}
      />
    );
  }

  switch (kind) {
    case 'boolean': {
      // tinyint(1): 1 and 0 (any other number is also "true" to MySQL, but shown as typed).
      const current = value === '1' || value === 'true' ? '1' : value === '0' || value === 'false' ? '0' : null;
      return (
        <div
          role="radiogroup"
          aria-labelledby={`${id}-label`}
          className={cn('inline-flex rounded-md border p-0.5', disabled && 'pointer-events-none opacity-50', ring)}
        >
          {(['1', '0'] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={current === v}
              data-field={v === '1' ? column.name : undefined}
              id={v === '1' ? id : undefined}
              disabled={disabled}
              onClick={() => onChange(v)}
              className={cn(
                'h-7 rounded-[5px] px-4 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground',
                current === v && 'bg-primary text-primary-foreground hover:text-primary-foreground',
              )}
            >
              {v === '1' ? 'true (1)' : 'false (0)'}
            </button>
          ))}
          {current === null && value && <span className="self-center px-3 font-mono text-xs">{value}</span>}
          {current === null && !value && placeholder && (
            <span className="self-center px-3 text-xs text-muted-foreground">{placeholder}</span>
          )}
        </div>
      );
    }

    case 'enum':
      return (
        <Select value={value || undefined} onValueChange={onChange} disabled={disabled}>
          <SelectTrigger {...common} className={cn('w-full font-mono text-[13px]', ring)}>
            <SelectValue placeholder={placeholder || 'Choose a value'} />
          </SelectTrigger>
          <SelectContent>
            {column.enumValues!.map((v) => (
              <SelectItem key={v} value={v} className="font-mono text-[13px]">
                {v}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );

    case 'date':
    case 'datetime':
    case 'time':
      return (
        <DateTimeField
          id={id}
          column={column}
          mode={kind}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          className={cn(kind === 'date' && 'sm:max-w-56', ring || undefined)}
          onChange={onChange}
        />
      );

    case 'uuid':
      return (
        <div className="flex gap-2">
          <Input
            {...common}
            value={value}
            placeholder={placeholder || '00000000-0000-0000-0000-000000000000'}
            onChange={(e) => onChange(e.target.value)}
            className={cn('font-mono text-[13px]', ring)}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 shrink-0"
            disabled={disabled}
            title={`Generate a new UUIDv${uuidVer}`}
            onClick={() => onChange(generateUuid(uuidVer))}
          >
            <Shuffle /> Generate <span className="font-mono text-[11px] text-muted-foreground">v{uuidVer}</span>
          </Button>
        </div>
      );

    case 'number':
      return (
        <Input
          {...common}
          inputMode="decimal"
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={
            value !== '' && !/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$|^[-+]?(Infinity|NaN)$/.test(value.trim())
          }
          className={cn('w-full font-mono text-[13px] tabular-nums', ring)}
        />
      );

    case 'json': {
      const err = jsonError(value);
      return (
        <div className="space-y-1.5">
          <Textarea
            {...common}
            value={value}
            placeholder={placeholder || '{}'}
            onChange={(e) => onChange(e.target.value)}
            aria-invalid={!!err}
            className={cn('max-h-80 min-h-24 font-mono text-[12.5px]', ring)}
          />
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className={err ? 'text-destructive' : 'text-muted-foreground'}>
              {err ? `Invalid JSON: ${err}` : value.trim() ? 'Valid JSON' : ''}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={disabled || !!err || !value.trim()}
              onClick={() => onChange(JSON.stringify(JSON.parse(value), null, 2))}
            >
              <Braces /> Format
            </Button>
          </div>
        </div>
      );
    }

    case 'line':
      return (
        <Input
          {...common}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          className={cn('font-mono text-[13px]', ring)}
        />
      );

    default:
      return (
        <Textarea
          {...common}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          className={cn('max-h-60 min-h-9 font-mono text-[13px]', ring)}
        />
      );
  }
}
