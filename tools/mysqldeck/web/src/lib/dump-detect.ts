import { readHead } from './file-preview';

export type FileKind = 'table' | 'dump-sql';

export interface DumpInfo {
  /** Tables seen in the first part of the file (CREATE TABLE / INSERT INTO). */
  tables: string[];
  /** The preview didn't cover the whole file, so there may be more. */
  partial: boolean;
  /** "mysqldump 8.4.0", "mysqldeck", … when the header says so. */
  source: string | null;
}

export interface Detection {
  kind: FileKind;
  gzip: boolean;
  dump?: DumpInfo;
}

const PREVIEW = 256 * 1024;

async function firstBytes(file: File, n: number): Promise<Uint8Array> {
  return new Uint8Array(await file.slice(0, n).arrayBuffer());
}

/** `db`.`t` or `t` → db.t / t */
const unquote = (s: string) => s.replace(/`/g, '');

/**
 * Work out whether a file is table data (CSV/TSV/JSON Lines) or a database
 * dump, from its contents as well as its name: dumps often have no extension.
 */
export async function detectFile(file: File): Promise<Detection> {
  const head = await firstBytes(file, 2);
  const gzip = head[0] === 0x1f && head[1] === 0x8b;

  const lower = file.name.toLowerCase().replace(/\.gz$/, '');
  const byName = /\.(sql|mysql|dump)$/.test(lower);
  const tableByName = /\.(csv|tsv|tab|ndjson|jsonl|json)$/.test(lower);
  if (tableByName) return { kind: 'table', gzip };

  let text = '';
  try {
    text = await readHead(file, gzip);
  } catch {
    return { kind: 'table', gzip };
  }
  const looksLikeDump =
    byName ||
    /^--\s*(MySQL dump|MariaDB dump|mysqldeck dump)/m.test(text) ||
    /^\s*(\/\*!\d{5}|SET\s+(NAMES|FOREIGN_KEY_CHECKS|@)|CREATE\s+TABLE|INSERT\s+INTO\s+`)/im.test(text);
  if (!looksLikeDump) return { kind: 'table', gzip };

  const tables = new Set<string>();
  for (const m of text.matchAll(
    /^\s*CREATE\s+(?:TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:`[^`]+`\.)?`[^`]+`|[\w$.]+)/gim,
  ))
    tables.add(unquote(m[1]!));
  for (const m of text.matchAll(/^INSERT\s+INTO\s+((?:`[^`]+`\.)?`[^`]+`|[\w$.]+)/gim)) tables.add(unquote(m[1]!));
  const version =
    /^--\s*(MySQL dump|MariaDB dump) ([\d.]+)/m.exec(text)?.slice(1, 3).join(' ').replace(/ dump/, 'dump') ??
    (/^--\s*mysqldeck dump/m.test(text) ? 'mysqldeck' : null);

  return {
    kind: 'dump-sql',
    gzip,
    dump: { tables: [...tables], partial: file.size > PREVIEW || gzip, source: version },
  };
}
