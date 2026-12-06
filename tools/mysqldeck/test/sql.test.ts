import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { alterSql } from '../src/shared/alter.js';
import { createTableSql, emptyColumn } from '../src/shared/create-table.js';
import { databasePresetSql, grantChangesSql, parseGrants, userActionSql } from '../src/shared/users.js';
import type { Column } from '../src/shared/types.js';
import { parseTreePlan } from '../src/db/perf.js';
import { errorPosition } from '../src/db/query.js';
import { readonlyRefusal, ScriptScanner, splitStatements, statementKeyword } from '../src/db/sql.js';
import { csvParser, tsvParser } from '../src/db/transfer.js';

const scan = (text: string) => new ScriptScanner().push(text, true).map((s) => s.sql);

describe('ScriptScanner', () => {
  it('splits on semicolons outside quotes, backticks and comments', () => {
    assert.deepEqual(
      scan(
        "INSERT INTO t VALUES ('a;b', \"c;d\", `e;f`); -- note; here\nSELECT 1 /* x; y */ ; # hash; comment\nSELECT 'it''s'",
      ),
      [
        "INSERT INTO t VALUES ('a;b', \"c;d\", `e;f`)",
        '-- note; here\nSELECT 1 /* x; y */',
        "# hash; comment\nSELECT 'it''s'",
      ],
    );
  });

  it('keeps backslash escapes inside strings', () => {
    assert.deepEqual(scan("SELECT 'a\\';b'; SELECT 2"), ["SELECT 'a\\';b'", 'SELECT 2']);
  });

  it('honours DELIMITER around routine bodies', () => {
    const out = scan(
      'DELIMITER ;;\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END;;\nDELIMITER ;\nCALL p();\n',
    );
    assert.deepEqual(out, ['CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END', 'CALL p()']);
  });

  it('keeps /*! version comments as statements, and leading comments with theirs', () => {
    const s = new ScriptScanner().push('/*!40101 SET NAMES utf8mb4 */;\n\n-- c\nSELECT 1;', true);
    assert.deepEqual(
      s.map((x) => [x.sql, x.line]),
      [
        ['/*!40101 SET NAMES utf8mb4 */', 1],
        ['-- c\nSELECT 1', 3],
      ],
    );
  });

  it('gives the same statements however the input is chunked', () => {
    const script = "SET a=1; -- x\nINSERT INTO `t;` VALUES ('x;y'); /* c */ SELECT \"q\";\nDELIMITER //\nSELECT 1//";
    const whole = scan(script);
    for (const size of [1, 2, 3, 7]) {
      const s = new ScriptScanner();
      const out: string[] = [];
      for (let i = 0; i < script.length; i += size) out.push(...s.push(script.slice(i, i + size), false).map((x) => x.sql));
      out.push(...s.push('', true).map((x) => x.sql));
      assert.deepEqual(out, whole, `chunk size ${size}`);
    }
  });

  it('splitStatements and statementKeyword', () => {
    assert.deepEqual(splitStatements('select 1; ; select 2;'), ['select 1', 'select 2']);
    assert.equal(statementKeyword('/* hi */ -- x\n with x as (select 1) select * from x'), 'WITH');
    assert.equal(statementKeyword('call p()'), 'CALL');
  });
});

describe('read-only guard', () => {
  it('allows reads', () => {
    for (const sql of [
      'select 1',
      'SHOW TABLES',
      'explain select 1',
      'WITH a AS (SELECT 1) SELECT * FROM a',
      'desc t',
      'TABLE t',
      'select 1; show databases',
    ])
      assert.equal(readonlyRefusal(sql), null, sql);
  });

  it('refuses writes and session changes', () => {
    for (const sql of [
      'insert into t values (1)',
      'select 1; drop table t',
      'SET SESSION TRANSACTION READ WRITE',
      'KILL 12',
      'FLUSH TABLES',
      "SELECT * FROM t INTO OUTFILE '/tmp/x'",
      'select 1 into dumpfile "/tmp/x"',
      'CALL p()',
    ])
      assert.notEqual(readonlyRefusal(sql), null, sql);
  });
});

describe('errorPosition', () => {
  it('maps "near … at line N" to an offset', () => {
    const sql = 'select 1;\nselect * frm t';
    const msg = "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'frm t' at line 1";
    assert.equal(errorPosition(sql, msg), sql.indexOf('frm t') + 1);
    assert.equal(errorPosition('select', "… near '' at line 1"), 6);
    assert.equal(errorPosition('select 1', 'Unknown column'), undefined);
  });
});

describe('EXPLAIN tree parsing', () => {
  it('builds the iterator tree with estimates and actuals', () => {
    const plan = parseTreePlan(
      [
        '-> Sort: total DESC  (actual time=0.31..0.31 rows=2 loops=1)',
        '    -> Table scan on <temporary>  (actual time=0.2..0.21 rows=2 loops=1)',
        '        -> Nested loop inner join  (cost=1.15 rows=2) (actual time=0.06..0.09 rows=3 loops=1)',
        '            -> Filter: (o.id > 0)  (cost=0.45 rows=2) (actual time=0.03..0.04 rows=3 loops=1)',
        '                -> Index range scan on o using PRIMARY over (0 < id)  (cost=0.45 rows=2) (actual time=0.02..0.03 rows=3 loops=1)',
        '            -> Single-row index lookup on c using PRIMARY (id=o.customer_id)  (cost=0.3 rows=1) (never executed)',
      ].join('\n'),
    );
    assert.equal(plan.operation, 'Sort: total DESC');
    assert.equal(plan.cost, undefined);
    assert.equal(plan.actualLastMs, 0.31);
    const join = plan.children[0]!.children[0]!;
    assert.equal(join.operation, 'Nested loop inner join');
    assert.deepEqual([join.cost, join.rows, join.actualRows, join.loops], [1.15, 2, 3, 1]);
    assert.equal(join.children.length, 2);
    assert.equal(join.children[0]!.children[0]!.operation, 'Index range scan on o using PRIMARY over (0 < id)');
    assert.equal(join.children[1]!.neverExecuted, true);
  });
});

describe('CSV and TSV parsing', () => {
  const parse = (p: ReturnType<typeof csvParser>, text: string, chunk = text.length) => {
    const out: { cells: (string | null)[]; line: number }[] = [];
    for (let i = 0; i < text.length; i += chunk) p.push(text.slice(i, i + chunk), out);
    p.push('', out, true);
    return out;
  };

  it('handles quotes, NULLs, embedded newlines and CRLF across chunks', () => {
    const text = 'a,b,c\r\n1,"x, ""y""",\r\n2,"",\n"multi\nline",z,3\n';
    for (const chunk of [1, 4, 1000]) {
      const rows = parse(csvParser(','), text, chunk);
      assert.deepEqual(
        rows.map((r) => r.cells),
        [
          ['a', 'b', 'c'],
          ['1', 'x, "y"', null],
          ['2', '', null],
          ['multi\nline', 'z', '3'],
        ],
        `chunk ${chunk}`,
      );
      assert.deepEqual(
        rows.map((r) => r.line),
        [1, 2, 3, 4],
      );
    }
  });

  it('rejects an unterminated quote', () => {
    assert.throws(() => parse(csvParser(','), 'a,"b\n'), /never closed/);
  });

  it('reads the TSV text format with \\N and escapes', () => {
    const out: { cells: (string | null)[]; line: number }[] = [];
    tsvParser().push('1\t\\N\ta\\tb\\nc\n', out, true);
    assert.deepEqual(out[0]!.cells, ['1', null, 'a\tb\nc']);
  });
});

describe('DDL builders', () => {
  it('creates tables with MySQL options', () => {
    const sql = createTableSql({
      schema: 'shop',
      name: 'orders',
      comment: "it's here",
      engine: 'InnoDB',
      collation: 'utf8mb4_bin',
      columns: [
        emptyColumn({ name: 'id', type: 'bigint unsigned', identity: true, primaryKey: true, nullable: false }),
        emptyColumn({
          name: 'customer_id',
          type: 'int',
          nullable: false,
          references: { schema: 'shop', table: 'customers', column: 'id', onDelete: 'CASCADE', onUpdate: 'NO ACTION' },
        }),
        emptyColumn({ name: 'note', type: 'text', comment: 'free text' }),
      ],
    });
    assert.match(sql, /^CREATE TABLE `shop`\.`orders` \(/);
    assert.match(sql, /`id` bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY/);
    assert.match(sql, /FOREIGN KEY \(`customer_id`\) REFERENCES `customers` \(`id`\) ON DELETE CASCADE/);
    assert.match(sql, /`note` text COMMENT 'free text'/);
    assert.match(sql, /\) ENGINE=InnoDB COLLATE=utf8mb4_bin COMMENT='it''s here';\n$/);
  });

  const col = (over: Partial<Column>): Column => ({
    name: 'c',
    type: 'varchar(20)',
    typeName: 'varchar',
    category: 'S',
    enumValues: null,
    nullable: true,
    default: null,
    identity: false,
    generated: false,
    generation: null,
    extra: '',
    charset: 'utf8mb4',
    collation: 'utf8mb4_bin',
    comment: null,
    ...over,
  });

  it('rebuilds the full column definition when changing one attribute', () => {
    const columns = [
      col({
        name: 'updated',
        type: 'datetime',
        typeName: 'datetime',
        category: 'D',
        charset: null,
        collation: null,
        nullable: false,
        default: 'CURRENT_TIMESTAMP',
        extra: 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP',
        comment: 'touched',
      }),
      col({ name: 'title', default: "'x'" }),
    ];
    const [rename] = alterSql('s', 't', { action: 'alterColumn', column: 'updated', newName: 'changed_at' }, columns);
    assert.equal(
      rename,
      "ALTER TABLE `s`.`t` CHANGE COLUMN `updated` `changed_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'touched';",
    );
    const [retype] = alterSql('s', 't', { action: 'alterColumn', column: 'title', type: 'varchar(50)' }, columns);
    assert.match(retype!, /CHANGE COLUMN `title` `title` varchar\(50\) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL DEFAULT 'x'/);
  });

  it('indexes and constraints', () => {
    const text = [col({ name: 'body', type: 'text', typeName: 'text' })];
    const [idx] = alterSql(
      's',
      't',
      {
        action: 'createIndex',
        name: '',
        columns: [{ name: 'body', desc: false }],
        unique: false,
        method: 'btree',
        online: true,
      },
      text,
    );
    assert.equal(idx, 'ALTER TABLE `s`.`t` ADD INDEX (`body`(191)), ALGORITHM=INPLACE, LOCK=NONE;');
    assert.deepEqual(alterSql('s', 't', { action: 'dropConstraint', name: 'PRIMARY', type: 'p' }), [
      'ALTER TABLE `s`.`t` DROP PRIMARY KEY;',
    ]);
    assert.deepEqual(alterSql('s', 't', { action: 'dropConstraint', name: 'fk', type: 'f' }), [
      'ALTER TABLE `s`.`t` DROP FOREIGN KEY `fk`;',
    ]);
  });
});

describe('accounts and grants', () => {
  const app = { user: 'app', host: '%' };

  it('keeps passwords out of statement text', () => {
    const s = userActionSql({
      action: 'create',
      user: "o'neil",
      host: 'localhost',
      password: 'secret',
      plugin: '',
      role: false,
      roles: [{ user: 'readers', host: '%' }],
    });
    assert.deepEqual(s, [
      { sql: "CREATE USER 'o''neil'@'localhost' IDENTIFIED BY ?;", password: true },
      { sql: "GRANT 'readers'@'%' TO 'o''neil'@'localhost';" },
      { sql: "SET DEFAULT ROLE ALL TO 'o''neil'@'localhost';" },
    ]);
    assert.ok(!JSON.stringify(s).includes('secret'));
    const renamed = userActionSql({ action: 'update', ...app, password: 'x', newHost: 'localhost' });
    assert.equal(renamed.at(-1)!.sql, "RENAME USER 'app'@'%' TO 'app'@'localhost';");
  });

  it('groups grant changes and escapes wildcard database names', () => {
    assert.deepEqual(
      grantChangesSql(app, [
        { level: 'database', db: 'my_db', privilege: 'SELECT', grant: true },
        { level: 'database', db: 'my_db', privilege: 'INSERT', grant: true },
        { level: 'table', db: 'my_db', table: 't', privilege: 'DELETE', grant: false },
      ]),
      ["GRANT SELECT, INSERT ON `my\\_db`.* TO 'app'@'%';", "REVOKE DELETE ON `my_db`.`t` FROM 'app'@'%';"],
    );
    assert.throws(() => grantChangesSql(app, [{ level: 'global', privilege: 'ALL; DROP', grant: true }]));
    assert.deepEqual(databasePresetSql(app, 'shop', 'read').at(-1), "GRANT SELECT, SHOW VIEW, EXECUTE ON `shop`.* TO 'app'@'%';");
  });

  it('parses SHOW GRANTS output', () => {
    const { privileges, roles } = parseGrants([
      'GRANT USAGE ON *.* TO `app`@`%`',
      'GRANT SELECT, INSERT, UPDATE (`email`, `name`) ON `my\\_db`.* TO `app`@`%` WITH GRANT OPTION',
      'GRANT ALL PRIVILEGES ON `shop`.`orders` TO `app`@`%`',
      'GRANT EXECUTE ON PROCEDURE `shop`.`p1` TO `app`@`%`',
      'GRANT `readers`@`%`,`writers`@`%` TO `app`@`%` WITH ADMIN OPTION',
    ]);
    assert.deepEqual(privileges[1], {
      level: 'database',
      db: 'my_db',
      table: null,
      routine: null,
      privileges: ['SELECT', 'INSERT'],
      columns: ['UPDATE (`email`, `name`)'],
      grantOption: true,
    });
    assert.equal(privileges[2]!.level, 'table');
    assert.deepEqual(privileges[2]!.privileges, ['ALL PRIVILEGES']);
    assert.equal(privileges[3]!.routine, 'PROCEDURE');
    assert.deepEqual(roles, [
      { user: 'readers', host: '%', admin: true },
      { user: 'writers', host: '%', admin: true },
    ]);
  });
});
