import { LIST_OPS, UNARY_OPS, type FilterOp } from '../shared/types.js';

export const quoteIdent = (name: string): string => `\`${name.replace(/`/g, '``')}\``;

export const qualified = (schema: string, table: string): string => `${quoteIdent(schema)}.${quoteIdent(table)}`;

/** A string literal safe in any sql_mode (with or without NO_BACKSLASH_ESCAPES). */
export function quoteLiteral(s: string): string {
  // NUL, newlines and Ctrl-Z can't survive every client and log intact: send those as hex.
  // oxlint-disable-next-line no-control-regex
  if (s.includes('\\') || /[\0\n\r\x1a]/.test(s)) return `0x${Buffer.from(s, 'utf8').toString('hex')}`;
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * SQL for each filter operator. `col` is a quoted identifier, `p` a `?`
 * placeholder. Text comparisons go through CAST(… AS CHAR) so they work on
 * every column type, and "contains"-style ones ignore case whatever the
 * column's collation.
 */
export const FILTER_SQL: Record<FilterOp, (col: string, p: string) => string> = {
  '=': (c, p) => `${c} = ${p}`,
  '!=': (c, p) => `${c} <> ${p}`,
  '<': (c, p) => `${c} < ${p}`,
  '<=': (c, p) => `${c} <= ${p}`,
  '>': (c, p) => `${c} > ${p}`,
  '>=': (c, p) => `${c} >= ${p}`,
  contains: (c, p) => `LOWER(CAST(${c} AS CHAR)) LIKE CONCAT('%', LOWER(${p}), '%')`,
  'not contains': (c, p) => `LOWER(CAST(${c} AS CHAR)) NOT LIKE CONCAT('%', LOWER(${p}), '%')`,
  'starts with': (c, p) => `LOWER(CAST(${c} AS CHAR)) LIKE CONCAT(LOWER(${p}), '%')`,
  'ends with': (c, p) => `LOWER(CAST(${c} AS CHAR)) LIKE CONCAT('%', LOWER(${p}))`,
  // mysql2 expands an array parameter into a list: IN ('a', 'b').
  in: (c, p) => `CAST(${c} AS CHAR) IN (${p})`,
  'not in': (c, p) => `CAST(${c} AS CHAR) NOT IN (${p})`,
  like: (c, p) => `CAST(${c} AS CHAR) LIKE ${p}`,
  'not like': (c, p) => `CAST(${c} AS CHAR) NOT LIKE ${p}`,
  regexp: (c, p) => `CAST(${c} AS CHAR) REGEXP ${p}`,
  'is null': (c) => `${c} IS NULL`,
  'is not null': (c) => `${c} IS NOT NULL`,
};

export const isUnaryOp = (op: FilterOp): boolean => UNARY_OPS.includes(op);
export const isListOp = (op: FilterOp): boolean => LIST_OPS.includes(op);

/** "a, b , c" → ["a", "b", "c"] for IN / NOT IN. */
export const splitList = (v: string): string[] =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

/* ------------------------------------------------------------------ */
/* Script scanning                                                     */
/* ------------------------------------------------------------------ */

export interface ScannedStatement {
  sql: string;
  /** 1-based line the statement starts on. */
  line: number;
}

/**
 * Incremental splitter for mysql-client style scripts (mysqldump output,
 * editor contents). Splits on the current delimiter outside quotes,
 * backticks and comments, and honours the client-side DELIMITER command used
 * around procedure and trigger bodies. `/*! … *\/` version comments are kept
 * as part of their statement: the server executes them.
 */
export class ScriptScanner {
  private buf = '';
  private pos = 0;
  private stmtStart = 0;
  private line = 1;
  private stmtLine = 1;
  private mode: 'normal' | 'single' | 'double' | 'backtick' | 'line-comment' | 'block-comment' = 'normal';
  private blank = true;
  private delimiter = ';';

  push(text: string, final: boolean): ScannedStatement[] {
    this.buf += text;
    const out: ScannedStatement[] = [];

    while (this.pos < this.buf.length) {
      const s = this.buf;
      const ch = s[this.pos]!;

      switch (this.mode) {
        case 'line-comment':
          if (ch === '\n') {
            this.mode = 'normal';
            this.line++;
          }
          this.pos++;
          continue;
        case 'block-comment':
          // A '*' at the end of the chunk may be the start of the closing '*/'.
          if (ch === '*' && this.pos + 1 >= s.length && !final) return this.compact(out);
          if (ch === '\n') this.line++;
          if (ch === '*' && s[this.pos + 1] === '/') {
            this.mode = 'normal';
            this.pos += 2;
          } else this.pos++;
          continue;
        case 'single':
        case 'double':
        case 'backtick': {
          if (ch === '\n') this.line++;
          const q = this.mode === 'single' ? "'" : this.mode === 'double' ? '"' : '`';
          if (ch === '\\' && this.mode !== 'backtick') {
            if (this.pos + 1 >= s.length && !final) return this.compact(out);
            if (s[this.pos + 1] === '\n') this.line++;
            this.pos += 2;
          } else if (ch === q) {
            if (this.pos + 1 >= s.length && !final) return this.compact(out); // could be a doubled quote
            if (s[this.pos + 1] === q) this.pos += 2;
            else {
              this.mode = 'normal';
              this.pos++;
            }
          } else this.pos++;
          continue;
        }
      }

      // normal mode
      if (this.blank) {
        if (/\s/.test(ch)) {
          if (ch === '\n') this.line++;
          this.pos++;
          this.stmtStart = this.pos;
          this.stmtLine = this.line;
          continue;
        }
        // DELIMITER is a client command: it takes the rest of the line, needs no terminator.
        if (ch === 'd' || ch === 'D') {
          const nl = s.indexOf('\n', this.pos);
          if (nl === -1 && !final) return this.compact(out);
          const lineText = s.slice(this.pos, nl === -1 ? s.length : nl);
          const m = /^delimiter\s+(\S+)\s*$/i.exec(lineText.replace(/\r$/, ''));
          if (m) {
            this.delimiter = m[1]!;
            this.pos = nl === -1 ? s.length : nl + 1;
            if (nl !== -1) this.line++;
            this.stmtStart = this.pos;
            this.stmtLine = this.line;
            continue;
          }
        }
      }

      if ((ch === '-' || ch === '/') && this.pos + 1 >= s.length && !final) return this.compact(out);
      if (ch === '#' || (ch === '-' && s[this.pos + 1] === '-' && /[\s]/.test(s[this.pos + 2] ?? (final ? ' ' : '')))) {
        if (ch === '-' && this.pos + 2 >= s.length && !final) return this.compact(out);
        this.mode = 'line-comment';
        this.pos += ch === '#' ? 1 : 2;
        continue;
      }
      if (ch === '-' && s[this.pos + 1] === '-' && this.pos + 2 >= s.length && !final) return this.compact(out);
      if (ch === '/' && s[this.pos + 1] === '*' && s[this.pos + 2] !== '!' && s[this.pos + 2] !== '+') {
        if (this.pos + 2 >= s.length && !final) return this.compact(out);
        this.mode = 'block-comment';
        this.pos += 2;
        continue;
      }
      if (s.startsWith(this.delimiter, this.pos)) {
        const sql = s.slice(this.stmtStart, this.pos).trim();
        this.pos += this.delimiter.length;
        if (sql && !isOnlyComments(sql)) out.push({ sql, line: this.stmtLine });
        this.stmtStart = this.pos;
        this.stmtLine = this.line;
        this.blank = true;
        continue;
      }
      if (this.delimiter.length > 1 && this.delimiter.startsWith(ch) && s.length - this.pos < this.delimiter.length) {
        if (!final) return this.compact(out); // the delimiter may be split across chunks
      }
      if (ch === '\n') this.line++;
      if (ch === "'") this.mode = 'single';
      else if (ch === '"') this.mode = 'double';
      else if (ch === '`') this.mode = 'backtick';
      this.blank = false;
      this.pos++;
    }

    if (final) {
      const tail = this.buf.slice(this.stmtStart).trim();
      if (tail && !isOnlyComments(tail)) out.push({ sql: tail, line: this.stmtLine });
      this.buf = '';
      this.pos = this.stmtStart = 0;
      return out;
    }
    return this.compact(out);
  }

  /** Drop consumed text so the buffer only holds the statement in progress. */
  private compact(out: ScannedStatement[]): ScannedStatement[] {
    if (this.stmtStart > 0) {
      this.buf = this.buf.slice(this.stmtStart);
      this.pos -= this.stmtStart;
      this.stmtStart = 0;
    }
    return out;
  }
}

function isOnlyComments(sql: string): boolean {
  return stripLeadingComments(sql) === '';
}

/**
 * Statement text without leading whitespace and comments, for classifying it.
 * A version comment such as `/*!40101 SET …*\/` is unwrapped, since MySQL runs it.
 */
export function stripLeadingComments(sql: string): string {
  let s = sql;
  for (;;) {
    const t = s.replace(/^\s+/, '');
    if (t.startsWith('#') || /^--(\s|$)/.test(t)) {
      const nl = t.indexOf('\n');
      s = nl === -1 ? '' : t.slice(nl + 1);
    } else if (/^\/\*[!+]/.test(t)) {
      return t.replace(/^\/\*[!+]\d*\s*/, '').replace(/\*\/\s*$/, '');
    } else if (t.startsWith('/*')) {
      const end = t.indexOf('*/');
      s = end === -1 ? '' : t.slice(end + 2);
    } else return t;
  }
}

/** Split SQL into statements, honouring quotes, comments and DELIMITER. */
export function splitStatements(sql: string): string[] {
  return new ScriptScanner().push(sql, true).map((s) => s.sql);
}

/** First keyword of a statement, upper-cased: SELECT, INSERT, CREATE… */
export function statementKeyword(sql: string): string {
  const head = stripLeadingComments(sql).replace(/^\(+\s*/, '');
  return (/^[A-Za-z]+/.exec(head)?.[0] ?? '').toUpperCase();
}

const READ_KEYWORDS = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'TABLE', 'VALUES', 'HELP', 'USE']);

/**
 * In --readonly mode the SQL editor accepts only statements that read. The
 * session is READ ONLY too, but that doesn't stop SET (which could turn it
 * off), KILL, FLUSH or SELECT … INTO OUTFILE.
 */
export function readonlyRefusal(sql: string): string | null {
  for (const stmt of splitStatements(sql)) {
    const kw = statementKeyword(stmt);
    if (!READ_KEYWORDS.has(kw))
      return `mysqldeck is running in --readonly mode: ${kw || 'this'} statements are not allowed.`;
    if (/\binto\s+(outfile|dumpfile)\b/i.test(stmt)) return 'mysqldeck is running in --readonly mode: INTO OUTFILE is not allowed.';
    if (kw === 'EXPLAIN' && /^\s*explain\s+analyze\b/i.test(stripLeadingComments(stmt)) && /\b(insert|update|delete|replace)\b/i.test(stmt))
      return 'mysqldeck is running in --readonly mode: EXPLAIN ANALYZE of a write is not allowed.';
  }
  return null;
}
