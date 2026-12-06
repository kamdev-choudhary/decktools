import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { createGunzip } from 'node:zlib';
import type { FieldPacket } from 'mysql2';
import { createSerializer, type ExportFormat, type ImportFormat, type ImportResponse } from '../shared/export.js';
import type { Cell, RowsRequest } from '../shared/types.js';
import { binaryColumns, coreConnection, exec, toCells, type DbContext } from './client.js';
import { UserError } from './errors.js';
import { getTableMeta } from './introspect.js';
import { buildQueryParts, READONLY_MESSAGE } from './rows.js';
import { qualified, quoteIdent } from './sql.js';
import { valueSql } from './values.js';

const BATCH = 2000;

export type ExportRequest = Pick<RowsRequest, 'schema' | 'table' | 'filters' | 'match' | 'sort' | 'dir'> & {
  format: ExportFormat;
};

/**
 * Stream every row matching the filters, serialized. mysql2 streams the
 * result row by row, so memory stays flat no matter how big the table is.
 */
export async function* exportRows(ctx: DbContext, req: ExportRequest, signal?: AbortSignal): AsyncGenerator<string> {
  const meta = await getTableMeta(ctx, req.schema, req.table);
  const { where, values, orderBy } = buildQueryParts(meta, req);
  const columns = meta.columns.map((c) => ({ name: c.name, typeName: c.typeName }));
  const sql = `SELECT ${meta.columns.map((c) => quoteIdent(c.name)).join(', ')} FROM ${qualified(req.schema, req.table)}${where}${orderBy}`;
  const serializer = createSerializer(req.format, columns, { schema: req.schema, table: req.table });

  const conn = await ctx.pool.getConnection();
  let finished = false;
  const query = coreConnection(conn).query({ sql, values, rowsAsArray: true });
  let binary: boolean[] = [];
  query.on('fields', (f: FieldPacket[]) => (binary = binaryColumns(f)));
  const rows = query.stream({ highWaterMark: BATCH }) as Readable;
  try {
    yield serializer.header();
    let index = 0;
    let chunk = '';
    for await (const r of rows) {
      if (signal?.aborted) return;
      chunk += serializer.row(toCells(r as unknown[], binary), index++);
      if (index % BATCH === 0) {
        yield chunk;
        chunk = '';
      }
    }
    if (chunk) yield chunk;
    yield serializer.footer();
    finished = true;
  } finally {
    // A result still streaming leaves the connection mid-protocol: throw it away.
    if (finished) conn.release();
    else {
      rows.destroy();
      conn.destroy();
    }
  }
}

export interface ImportRequest {
  schema: string;
  table: string;
  format: ImportFormat;
  /** Target table columns, in the order they appear in the file (CSV/TSV) or to pick from each object (NDJSON). */
  columns: string[];
  /** NDJSON only: the object key to read for each entry of `columns` (defaults to the column names). */
  keys?: string[];
  /** CSV/TSV: the first line is a header to skip. */
  header: boolean;
  /** CSV only. */
  delimiter: string;
  gzip: boolean;
  /** Empty the table first (inside the same transaction). */
  truncate: boolean;
}

/** A parsed record and the line it started on. */
interface Record_ {
  cells: Cell[];
  line: number;
}

/**
 * RFC 4180 CSV → records. An unquoted empty field is NULL, a quoted one ("")
 * an empty string: the same convention mysqldeck's CSV export uses.
 */
export function csvParser(delimiter: string) {
  let field = '';
  let quoted = false; // the current field started with a quote
  let inQuotes = false;
  let pendingQuote = false; // saw a quote inside quotes: either "" or the closing quote
  let cells: Cell[] = [];
  let line = 1;
  let recordLine = 1;
  let atFieldStart = true;
  let lastWasCr = false;

  const endField = () => {
    cells.push(!quoted && field === '' ? null : field);
    field = '';
    quoted = false;
    atFieldStart = true;
  };

  return {
    push(text: string, out: Record_[], final = false) {
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]!;
        if (pendingQuote) {
          pendingQuote = false;
          if (ch === '"') {
            field += '"';
            continue;
          }
          inQuotes = false; // that quote closed the field; handle ch normally below
        }
        if (inQuotes) {
          if (ch === '"') pendingQuote = true;
          else {
            if (ch === '\n') line++;
            field += ch;
          }
          continue;
        }
        if (ch === '"' && atFieldStart) {
          inQuotes = true;
          quoted = true;
          atFieldStart = false;
          continue;
        }
        if (ch === delimiter) {
          endField();
          continue;
        }
        if (ch === '\n' || ch === '\r') {
          if (ch === '\n' && lastWasCr) {
            lastWasCr = false;
            continue; // the \n of a \r\n
          }
          lastWasCr = ch === '\r';
          line++;
          endField();
          // A blank line is no record at all.
          if (!(cells.length === 1 && cells[0] === null)) out.push({ cells, line: recordLine });
          cells = [];
          recordLine = line;
          continue;
        }
        lastWasCr = false;
        atFieldStart = false;
        field += ch;
      }
      if (final) {
        if (pendingQuote) {
          pendingQuote = false;
          inQuotes = false;
        }
        if (inQuotes) throw new UserError(`Line ${recordLine}: a quoted field is never closed`);
        if (field !== '' || quoted || cells.length) {
          endField();
          out.push({ cells, line: recordLine });
          cells = [];
        }
      }
    },
  };
}

const TSV_ESCAPES: Record<string, string> = { '0': '\0', b: '\b', n: '\n', r: '\r', t: '\t', Z: '\x1a', '\\': '\\' };

/** LOAD DATA / SELECT … INTO OUTFILE text format: tab-separated, \N is NULL, backslash escapes. */
export function tsvParser() {
  let buffered = '';
  let line = 0;
  const parseLine = (l: string, out: Record_[]) => {
    line++;
    const text = l.replace(/\r$/, '');
    if (!text) return;
    out.push({
      line,
      cells: text.split('\t').map((f) => (f === '\\N' ? null : f.replace(/\\(.)/g, (_, c: string) => TSV_ESCAPES[c] ?? c))),
    });
  };
  return {
    push(text: string, out: Record_[], final = false) {
      buffered += text;
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const l of lines) parseLine(l, out);
      if (final && buffered) {
        parseLine(buffered, out);
        buffered = '';
      }
    },
  };
}

/** JSON Lines: one object per line, picking `keys`. Objects and arrays are stored as JSON text. */
export function ndjsonParser(keys: string[]) {
  let buffered = '';
  let line = 0;
  const parseLine = (l: string, out: Record_[]) => {
    line++;
    const t = l.trim();
    if (!t) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(t) as Record<string, unknown>;
    } catch {
      throw new UserError(`Line ${line} is not valid JSON`);
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new UserError(`Line ${line} is not a JSON object`);
    out.push({
      line,
      cells: keys.map((k) => {
        const v = obj[k];
        if (v === null || v === undefined) return null;
        if (typeof v === 'boolean') return v ? '1' : '0';
        return typeof v === 'object' ? JSON.stringify(v) : String(v);
      }),
    });
  };
  return {
    push(text: string, out: Record_[], final = false) {
      buffered += text;
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const l of lines) parseLine(l, out);
      if (final && buffered) {
        parseLine(buffered, out);
        buffered = '';
      }
    },
  };
}

/** Counts bytes flowing through, for the response summary. */
function byteCounter() {
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      counter.bytes += chunk.length;
      cb(null, chunk);
    },
  }) as Transform & { bytes: number };
  counter.bytes = 0;
  return counter;
}

/** Rows per INSERT statement. */
const INSERT_BATCH = 500;

/**
 * Stream an uploaded file into the table with multi-row INSERTs, all in one
 * transaction: any bad row rolls the whole import back. (LOAD DATA LOCAL
 * would be faster but is off by default on MySQL 8.)
 */
export async function importRows(ctx: DbContext, req: ImportRequest, body: Readable): Promise<ImportResponse> {
  if (ctx.readonly) throw new UserError(READONLY_MESSAGE, 403);
  const meta = await getTableMeta(ctx, req.schema, req.table);
  if (meta.kind !== 'r') throw new UserError('Data can only be imported into tables');
  if (!req.columns.length) throw new UserError('Choose at least one column to import');
  const byName = new Map(meta.columns.map((c) => [c.name, c]));
  for (const c of req.columns) if (!byName.has(c)) throw new UserError(`Unknown column "${c}"`);
  if (new Set(req.columns).size !== req.columns.length) throw new UserError('Each column can only be mapped once');
  if (req.delimiter.length !== 1) throw new UserError('Delimiter must be a single character');
  if (req.keys?.length && req.keys.length !== req.columns.length)
    throw new UserError('keys and columns must be the same length');

  const rel = qualified(req.schema, req.table);
  const cols = req.columns.map((c) => byName.get(c)!);
  const head = `INSERT INTO ${rel} (${req.columns.map(quoteIdent).join(', ')}) VALUES `;
  const parser =
    req.format === 'csv'
      ? csvParser(req.delimiter)
      : req.format === 'tsv'
        ? tsvParser()
        : ndjsonParser(req.keys?.length ? req.keys : req.columns);
  let skipHeader = req.header && req.format !== 'ndjson';

  const started = performance.now();
  const counter = byteCounter();
  let source: Readable = body.pipe(counter);
  body.on('error', (e) => counter.destroy(e));
  if (req.gzip) {
    const gunzip = createGunzip();
    counter.on('error', (e) => gunzip.destroy(e));
    source = counter.pipe(gunzip);
  }
  source.setEncoding('utf8');

  const conn = await ctx.pool.getConnection();
  let rowCount = 0;
  const flush = async (records: Record_[]) => {
    if (!records.length) return;
    const values: unknown[] = [];
    const tuples = records.map((rec) => {
      if (rec.cells.length !== cols.length)
        throw new UserError(`Line ${rec.line}: expected ${cols.length} values but found ${rec.cells.length}`);
      return `(${rec.cells
        .map((v, i) => {
          const p = valueSql(cols[i], v);
          values.push(p.param);
          return p.sql;
        })
        .join(', ')})`;
    });
    try {
      await conn.query(head + tuples.join(', '), values);
    } catch (e) {
      const err = e as Error & { sqlMessage?: string; detail?: string };
      const first = records[0]!.line;
      const last = records.at(-1)!.line;
      // "at row N" counts from the start of this INSERT batch.
      const row = /at row (\d+)/.exec(err.sqlMessage ?? '');
      const at = row ? records[Number(row[1]) - 1]?.line : undefined;
      if (err.sqlMessage) err.detail = at ? `Line ${at} of the file.` : `Somewhere in lines ${first}–${last} of the file.`;
      throw err;
    }
    rowCount += records.length;
  };

  try {
    await conn.query('START TRANSACTION');
    // DELETE rather than TRUNCATE: TRUNCATE commits implicitly and couldn't be rolled back.
    if (req.truncate) await exec(conn, `DELETE FROM ${rel}`);
    let pending: Record_[] = [];
    const take = async (out: Record_[]) => {
      for (const rec of out) {
        if (skipHeader) {
          skipHeader = false;
          continue;
        }
        pending.push(rec);
        if (pending.length >= INSERT_BATCH) {
          await flush(pending);
          pending = [];
        }
      }
    };
    for await (const chunk of source) {
      const out: Record_[] = [];
      parser.push(chunk as string, out);
      await take(out);
    }
    const out: Record_[] = [];
    parser.push('', out, true);
    await take(out);
    await flush(pending);
    await conn.query('COMMIT');
    return { rowCount, ms: performance.now() - started, bytes: counter.bytes };
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => {});
    if ((err as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE')
      throw new UserError('Upload was cancelled; nothing was imported.');
    if ((err as NodeJS.ErrnoException).code === 'Z_DATA_ERROR')
      throw new UserError('The file is not valid gzip; nothing was imported.');
    throw err;
  } finally {
    conn.release();
    source.destroy();
  }
}
