import type { Cell, Column } from '../shared/types.js';

const HEX = /^0x([0-9a-f]*)$/i;

/**
 * How a value from the UI goes into a statement for a given column: the
 * placeholder SQL and its parameter. Values arrive as MySQL's own text
 * rendering, so most go in as strings and MySQL converts them; binary data
 * (shown as 0x…) and BIT (shown as a number) need a little help.
 */
export function valueSql(col: Column | undefined, v: Cell): { sql: string; param: unknown } {
  if (v === null || !col) return { sql: '?', param: v };
  if (col.typeName === 'bit') return { sql: 'CAST(? AS UNSIGNED)', param: v.trim() };
  if (col.category === 'B') {
    const m = HEX.exec(v.trim());
    return { sql: '?', param: m ? Buffer.from(m[1]!.length % 2 ? `0${m[1]}` : m[1]!, 'hex') : v };
  }
  if (col.category === 'G') {
    const m = HEX.exec(v.trim());
    // Hex is MySQL's internal format (SRID + WKB) as shown in the grid; anything else is taken as WKT.
    return m ? { sql: '?', param: Buffer.from(m[1]!, 'hex') } : { sql: 'ST_GeomFromText(?)', param: v };
  }
  return { sql: '?', param: v };
}
