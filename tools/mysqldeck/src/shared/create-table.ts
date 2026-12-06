/**
 * Builds CREATE TABLE statements from a structured spec. Shared so the UI can
 * preview exactly the SQL the server will run.
 */

/** InnoDB doesn't support SET DEFAULT. */
export const FK_ACTIONS = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL'] as const;
export type FkAction = (typeof FK_ACTIONS)[number];

export const ENGINES = ['InnoDB', 'MyISAM', 'MEMORY', 'ARCHIVE'] as const;

export interface NewColumn {
  name: string;
  /** A MySQL type such as `varchar(255)`, `decimal(10,2)`, `int unsigned` or `enum('a','b')`. */
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  unique: boolean;
  /** AUTO_INCREMENT (integer types; the column must be a key). */
  identity: boolean;
  /** A SQL expression, e.g. `CURRENT_TIMESTAMP`, `0`, `'draft'`, `(UUID())`. Empty for none. */
  default: string;
  references: { schema: string; table: string; column: string; onDelete: FkAction; onUpdate: FkAction } | null;
  comment: string;
}

export interface NewTable {
  schema: string;
  name: string;
  columns: NewColumn[];
  comment: string;
  engine: string;
  /** Empty for the database default. */
  collation: string;
}

export const quoteIdent = (name: string): string => `\`${name.replace(/`/g, '``')}\``;
/** A string literal for the default sql_mode (backslash escapes on). */
export const quoteLiteral = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;

const QUOTED = `'(?:[^'\\\\]|''|\\\\.)*'`;
const ENUM_RE = new RegExp(`^(enum|set)\\s*\\(\\s*${QUOTED}(\\s*,\\s*${QUOTED})*\\s*\\)$`, 'i');
/** Words, (n[,m]) modifiers and trailing words (unsigned, zerofill, character set x): no room for injection. */
const TYPE_RE = /^[A-Za-z_][\w ]*(\(\s*\d+\s*(,\s*\d+\s*)?\))?[\w ]*$/;
export const isValidType = (t: string): boolean => {
  const s = t.trim();
  return s.length > 0 && s.length <= 4096 && (TYPE_RE.test(s) ? s.length <= 128 : ENUM_RE.test(s));
};

const INTEGER_RE = /^(tinyint|smallint|mediumint|int|integer|bigint)(\s*\(\s*\d+\s*\))?(\s+unsigned)?(\s+zerofill)?$/i;
export const isIntegerType = (t: string): boolean => INTEGER_RE.test(t.trim());

/** TEXT and BLOB columns can only be indexed on a prefix. */
export const needsPrefixLength = (t: string): boolean => /^(tiny|medium|long)?(text|blob)\b/i.test(t.trim());

/** Problems that would make the statement fail, in UI-friendly words. Empty when valid. */
export function validateColumn(c: NewColumn, label: string): string[] {
  const errors: string[] = [];
  if (!c.name.trim()) errors.push(`${label}: needs a name.`);
  if (c.name.length > 64) errors.push(`${label}: names are limited to 64 characters.`);
  if (/\s$/.test(c.name)) errors.push(`${label}: names can't end with a space.`);
  if (!isValidType(c.type)) errors.push(`${label}: "${c.type}" is not a valid type.`);
  if (c.identity && !isIntegerType(c.type)) errors.push(`${label}: auto-increment needs an integer type.`);
  if (c.identity && c.default.trim()) errors.push(`${label}: auto-increment columns can't have a default.`);
  if (c.identity && !c.primaryKey && !c.unique) errors.push(`${label}: an auto-increment column must be a key (primary or unique).`);
  if ((c.primaryKey || c.unique) && needsPrefixLength(c.type))
    errors.push(`${label}: TEXT and BLOB columns can't be a key; use varchar or varbinary.`);
  if (c.references && (!c.references.table || !c.references.column))
    errors.push(`${label}: pick the referenced table and column.`);
  return errors;
}

export function validateTable(t: NewTable): string[] {
  const errors: string[] = [];
  if (!t.name.trim()) errors.push('Give the table a name.');
  if (t.name.length > 64) errors.push('Table names are limited to 64 characters.');
  if (!t.columns.length) errors.push('Add at least one column.');
  if (t.columns.filter((c) => c.identity).length > 1) errors.push('A table can have only one auto-increment column.');
  const seen = new Set<string>();
  t.columns.forEach((c, i) => {
    const label = c.name.trim() || `Column ${i + 1}`;
    // Column names are case-insensitive in MySQL.
    if (c.name.trim() && seen.has(c.name.toLowerCase())) errors.push(`${label}: duplicate column name.`);
    seen.add(c.name.toLowerCase());
    errors.push(...validateColumn(c, label));
  });
  return errors;
}

/** `name type [NOT NULL] [DEFAULT …] [AUTO_INCREMENT] [PRIMARY KEY|UNIQUE] [COMMENT …]` for CREATE / ADD COLUMN. */
export function columnDefinition(c: NewColumn, inlinePrimaryKey: boolean): string {
  let line = `${quoteIdent(c.name)} ${c.type.trim()}`;
  if (!c.nullable || inlinePrimaryKey) line += ' NOT NULL';
  if (c.default.trim() && !c.identity) line += ` DEFAULT ${c.default.trim()}`;
  if (c.identity) line += ' AUTO_INCREMENT';
  if (inlinePrimaryKey) line += ' PRIMARY KEY';
  else if (c.unique && !c.primaryKey) line += ' UNIQUE';
  if (c.comment.trim()) line += ` COMMENT ${quoteLiteral(c.comment.trim())}`;
  return line;
}

export function foreignKeyClause(column: string, r: NonNullable<NewColumn['references']>, sameSchema?: string): string {
  const target = r.schema === sameSchema ? quoteIdent(r.table) : `${quoteIdent(r.schema)}.${quoteIdent(r.table)}`;
  let line = `FOREIGN KEY (${quoteIdent(column)}) REFERENCES ${target} (${quoteIdent(r.column)})`;
  if (r.onDelete !== 'NO ACTION') line += ` ON DELETE ${r.onDelete}`;
  if (r.onUpdate !== 'NO ACTION') line += ` ON UPDATE ${r.onUpdate}`;
  return line;
}

/** The CREATE TABLE statement for a spec. Call validateTable first. */
export function createTableSql(t: NewTable): string {
  const table = `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`;
  const pk = t.columns.filter((c) => c.primaryKey);
  const lines: string[] = [];

  for (const c of t.columns) lines.push(columnDefinition(c, pk.length === 1 && c.primaryKey));
  if (pk.length > 1) lines.push(`PRIMARY KEY (${pk.map((c) => quoteIdent(c.name)).join(', ')})`);
  for (const c of t.columns) if (c.references) lines.push(foreignKeyClause(c.name, c.references, t.schema));

  const options: string[] = [];
  if (t.engine.trim()) options.push(`ENGINE=${t.engine.trim().replace(/\W/g, '')}`);
  if (t.collation.trim()) options.push(`COLLATE=${t.collation.trim().replace(/\W/g, '')}`);
  if (t.comment.trim()) options.push(`COMMENT=${quoteLiteral(t.comment.trim())}`);
  return `CREATE TABLE ${table} (\n  ${lines.join(',\n  ')}\n)${options.length ? ` ${options.join(' ')}` : ''};\n`;
}

export const emptyColumn = (over: Partial<NewColumn> = {}): NewColumn => ({
  name: '',
  type: 'varchar(255)',
  nullable: true,
  primaryKey: false,
  unique: false,
  identity: false,
  default: '',
  references: null,
  comment: '',
  ...over,
});
