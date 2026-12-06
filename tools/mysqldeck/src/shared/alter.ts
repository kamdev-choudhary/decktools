/**
 * ALTER TABLE statements for the Structure tab. Shared so the UI previews
 * exactly what the server runs.
 */
import type { Column } from './types.js';
import {
  columnDefinition,
  foreignKeyClause,
  isValidType,
  needsPrefixLength,
  quoteIdent,
  quoteLiteral,
  validateColumn,
  type NewColumn,
} from './create-table.js';

export const INDEX_METHODS = ['btree', 'hash', 'fulltext', 'spatial'] as const;
export type IndexMethod = (typeof INDEX_METHODS)[number];

export type AlterAction =
  | { action: 'addColumn'; column: NewColumn }
  | {
      action: 'alterColumn';
      column: string;
      newName?: string;
      type?: string;
      nullable?: boolean;
      /** A SQL expression; null drops the default. Omit to leave it. */
      default?: string | null;
      /** Null removes the comment. Omit to leave it. */
      comment?: string | null;
    }
  | { action: 'dropColumn'; column: string }
  | {
      action: 'createIndex';
      /** Empty lets MySQL pick a name. */
      name: string;
      /** `length` indexes a prefix (needed for TEXT and BLOB). */
      columns: { name: string; desc: boolean; length?: number | null }[];
      unique: boolean;
      method: IndexMethod;
      /** ALGORITHM=INPLACE, LOCK=NONE: fail rather than block writes while building. */
      online: boolean;
    }
  | { action: 'dropIndex'; name: string }
  | { action: 'dropConstraint'; name: string; /** p, u, f or c */ type: string };

export function validateAlter(a: AlterAction): string[] {
  switch (a.action) {
    case 'addColumn':
      return validateColumn(a.column, 'Column');
    case 'alterColumn': {
      const e: string[] = [];
      if (a.newName !== undefined && !a.newName.trim()) e.push('The column needs a name.');
      if (a.newName && a.newName.length > 64) e.push('Names are limited to 64 characters.');
      if (a.type !== undefined && !isValidType(a.type)) e.push(`"${a.type}" is not a valid type.`);
      return e;
    }
    case 'createIndex': {
      const e: string[] = [];
      if (!a.columns.length) e.push('Pick at least one column.');
      if (a.name.length > 64) e.push('Names are limited to 64 characters.');
      if (a.unique && (a.method === 'fulltext' || a.method === 'spatial'))
        e.push(`${a.method === 'fulltext' ? 'Full-text' : 'Spatial'} indexes can't be unique.`);
      if (a.method === 'spatial' && a.columns.length !== 1) e.push('A spatial index covers exactly one column.');
      return e;
    }
    default:
      return [];
  }
}

/**
 * The full column definition MODIFY / CHANGE COLUMN needs: MySQL replaces the
 * whole definition, so everything not being changed is carried over from the
 * current column (charset, collation, default, ON UPDATE, AUTO_INCREMENT,
 * generated expression, visibility and comment).
 */
/** Types that carry a character set: char, varchar, the text types, enum and set. */
const TEXT_TYPE = /^\s*((var)?char|(tiny|medium|long)?text|enum|set)\b/i;

export function changedColumnDefinition(
  current: Column,
  change: Extract<AlterAction, { action: 'alterColumn' }>,
): string {
  const type = change.type?.trim() || current.type;
  const typeChanged = change.type !== undefined && change.type.trim().toLowerCase() !== current.type.toLowerCase();
  let def = type;
  // Keep the column's charset while it stays a text type, unless the new type names its own.
  const keepsCharset = typeChanged ? TEXT_TYPE.test(type) && !/\b(character\s+set|charset|collate)\b/i.test(type) : true;
  if (keepsCharset && current.collation && TEXT_TYPE.test(current.type))
    def += ` CHARACTER SET ${current.charset} COLLATE ${current.collation}`;
  if (current.generated && current.generation)
    def += ` GENERATED ALWAYS AS (${current.generation}) ${/STORED/i.test(current.extra) ? 'STORED' : 'VIRTUAL'}`;
  const nullable = change.nullable ?? current.nullable;
  def += nullable ? ' NULL' : ' NOT NULL';
  const dflt = change.default !== undefined ? change.default : current.default;
  if (dflt?.trim() && !current.identity && !current.generated) def += ` DEFAULT ${dflt.trim()}`;
  const onUpdate = /on update (current_timestamp(\(\d*\))?)/i.exec(current.extra);
  if (onUpdate) def += ` ON UPDATE ${onUpdate[1]!.toUpperCase()}`;
  if (current.identity) def += ' AUTO_INCREMENT';
  if (/\bINVISIBLE\b/i.test(current.extra)) def += ' INVISIBLE';
  const comment = change.comment !== undefined ? change.comment : current.comment;
  if (comment?.trim()) def += ` COMMENT ${quoteLiteral(comment.trim())}`;
  return def;
}

/**
 * The statements for one change, in the order they must run. `columns` is
 * the table's current columns (needed to rebuild a changed column's definition).
 */
export function alterSql(schema: string, table: string, a: AlterAction, columns: Column[] = []): string[] {
  const rel = `${quoteIdent(schema)}.${quoteIdent(table)}`;
  const alter = (clause: string) => `ALTER TABLE ${rel} ${clause};`;

  switch (a.action) {
    case 'addColumn': {
      const c = a.column;
      const clauses = [`ADD COLUMN ${columnDefinition(c, c.primaryKey)}`];
      if (c.references) clauses.push(`ADD ${foreignKeyClause(c.name, c.references, schema)}`);
      return [`ALTER TABLE ${rel}\n  ${clauses.join(',\n  ')};`];
    }
    case 'alterColumn': {
      const current = columns.find((c) => c.name === a.column);
      if (!current) throw new Error(`Unknown column "${a.column}"`);
      const newName = a.newName?.trim() || a.column;
      return [alter(`CHANGE COLUMN ${quoteIdent(a.column)} ${quoteIdent(newName)} ${changedColumnDefinition(current, a)}`)];
    }
    case 'dropColumn':
      return [alter(`DROP COLUMN ${quoteIdent(a.column)}`)];
    case 'createIndex': {
      const plain = a.method === 'btree' || a.method === 'hash';
      const cols = a.columns
        .map((c) => {
          const col = columns.find((x) => x.name === c.name);
          // TEXT/BLOB must be indexed on a prefix; default to 191 characters (fits any utf8mb4 key).
          const length = c.length ?? (plain && col && needsPrefixLength(col.type) ? 191 : null);
          return `${quoteIdent(c.name)}${length ? `(${Math.trunc(length)})` : ''}${c.desc && plain ? ' DESC' : ''}`;
        })
        .join(', ');
      const kind = a.method === 'fulltext' ? 'FULLTEXT ' : a.method === 'spatial' ? 'SPATIAL ' : a.unique ? 'UNIQUE ' : '';
      const using = a.method === 'hash' ? ' USING HASH' : '';
      const name = a.name.trim() ? `${quoteIdent(a.name.trim())} ` : '';
      return [
        alter(`ADD ${kind}INDEX ${name}(${cols})${using}${a.online ? ', ALGORITHM=INPLACE, LOCK=NONE' : ''}`),
      ];
    }
    case 'dropIndex':
      return [alter(a.name === 'PRIMARY' ? 'DROP PRIMARY KEY' : `DROP INDEX ${quoteIdent(a.name)}`)];
    case 'dropConstraint':
      switch (a.type) {
        case 'p':
          return [alter('DROP PRIMARY KEY')];
        case 'f':
          return [alter(`DROP FOREIGN KEY ${quoteIdent(a.name)}`)];
        case 'u':
          return [alter(`DROP INDEX ${quoteIdent(a.name)}`)];
        default:
          return [alter(`DROP CHECK ${quoteIdent(a.name)}`)];
      }
  }
}
