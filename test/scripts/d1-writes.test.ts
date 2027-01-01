/**
 * マイグレーションを当てる前に、D1 に書く行数を見積もる。見本の SQL と行数は作り物。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  autoIndexCount,
  estimate,
  type Estimate,
  estimateEmpty,
  type Kind,
  loadSchema,
  parseArgs,
  parseRowsArg,
  priorMigrations,
  renderReport,
  rowsOfWranglerCounts,
} from "../../scripts/d1-writes.ts";
import { splitStatements, type Statement } from "../../scripts/sql-statements.ts";

const FIXTURES = new URL("fixtures/d1-writes/", import.meta.url);
const SCHEMA = new URL("schema/", FIXTURES);
const read = (url: URL): string => readFileSync(url, "utf8");
const INIT = read(new URL("0001_init.sql", SCHEMA));
const REBUILD = read(new URL("0002_rebuild.sql", SCHEMA));
const COLUMNS = read(new URL("0003_columns.sql", SCHEMA));
const MIGRATIONS = new URL("../../migrations/", import.meta.url);

const rows = (entries: Record<string, number>): Map<string, number> =>
  new Map(Object.entries(entries));

const ok = (e: Estimate): Extract<Estimate, { ok: true }> => {
  assert.ok(e.ok, e.ok ? "" : `渡されていない表: ${e.missing.join(", ")}`);
  return e;
};

describe("splitStatements", () => {
  it("注釈を除き、文字列・注釈の中の ; では区切らない", () => {
    const st = splitStatements(REBUILD);
    assert.equal(st.length, 8);
    assert.match(st[1]!.text, /'a;b'/u);
    assert.doesNotMatch(st[1]!.masked, /a;b/u);
    assert.ok(st.every((s) => !s.text.includes("--") && !s.text.includes("/*")));
  });

  it("CREATE TRIGGER の本体は END まで 1 つの文にする", () => {
    const st = splitStatements(
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET x = 1; DELETE FROM c; END; SELECT 1;",
    );
    assert.equal(st.length, 2);
    assert.match(st[0]!.text, /END$/u);
  });

  const same = (text: string): Statement => ({ text, masked: text });
  const trigger = (temp: string): string =>
    `CREATE ${temp} TRIGGER t AFTER INSERT ON a BEGIN DELETE FROM b; END`;
  const cases: [what: string, sql: string, statements: Statement[]][] = [
    [
      "'' は文字列の中の引用符",
      "SELECT 'it''s;x'; SELECT 2;",
      [{ text: "SELECT 'it''s;x'", masked: "SELECT ''" }, same("SELECT 2")],
    ],
    [
      '"" は名前の中の引用符',
      'SELECT "a"";b"; SELECT 2;',
      [same('SELECT "a"";b"'), same("SELECT 2")],
    ],
    ["`…` の中の ;", "SELECT `a;b`; SELECT 2;", [same("SELECT `a;b`"), same("SELECT 2")]],
    ["[…] の中の ;", "SELECT [a;b]; SELECT 2;", [same("SELECT [a;b]"), same("SELECT 2")]],
    [
      "文字列の中の注釈の記号",
      "SELECT '--x', '/*y*/'; SELECT 2",
      [{ text: "SELECT '--x', '/*y*/'", masked: "SELECT '', ''" }, same("SELECT 2")],
    ],
    ["1 つだけの - と /", "SELECT 1 - 2 / 3", [same("SELECT 1 - 2 / 3")]],
    ["改行なしで終わる --", "SELECT 1 -- a;b", [same("SELECT 1")]],
    ["閉じていない /*", "SELECT 1 /* a;b", [same("SELECT 1")]],
    ["閉じていない '", "SELECT 'a;b", [{ text: "SELECT 'a;b", masked: "SELECT ''" }]],
    ['閉じていない "', 'SELECT "a;b', [same('SELECT "a;b')]],
    ["閉じていない [", "SELECT [a;b", [same("SELECT [a;b")]],
    ["TEMP TRIGGER", `${trigger("TEMP")}; SELECT 1;`, [same(trigger("TEMP")), same("SELECT 1")]],
    [
      "TEMPORARY TRIGGER",
      `${trigger("TEMPORARY")}; SELECT 1;`,
      [same(trigger("TEMPORARY")), same("SELECT 1")],
    ],
    [
      "END の無い TRIGGER",
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN DELETE FROM b",
      [same("CREATE TRIGGER t AFTER INSERT ON a BEGIN DELETE FROM b")],
    ],
    ["; だけ", "; ;", []],
    ["空の文字列", "", []],
  ];
  for (const [what, sql, statements] of cases) {
    it(`${what}: ${sql}`, () => {
      assert.deepEqual(splitStatements(sql), statements);
    });
  }
});

describe("autoIndexCount", () => {
  it("UNIQUE と PRIMARY KEY (…) を数え、INTEGER PRIMARY KEY の 1 列は数えない", () => {
    assert.equal(autoIndexCount("id INTEGER PRIMARY KEY, name TEXT UNIQUE"), 1);
    assert.equal(autoIndexCount("a TEXT, b TEXT, PRIMARY KEY (a, b)"), 1);
    assert.equal(autoIndexCount("id INTEGER, x TEXT, PRIMARY KEY (id)"), 0);
    assert.equal(autoIndexCount("id TEXT PRIMARY KEY, x TEXT, UNIQUE (x, id)"), 2);
  });

  const cases: [body: string, count: number][] = [
    ["a TEXT, b TEXT, CONSTRAINT u UNIQUE (a, b)", 1],
    ["a TEXT, b TEXT, CONSTRAINT p PRIMARY KEY (a, b)", 1],
    ["id INTEGER, CONSTRAINT p PRIMARY KEY (id)", 0],
    ["a TEXT, CHECK (a <> ''), FOREIGN KEY (a) REFERENCES t (id)", 0],
    ["id INTEGER PRIMARY KEY", 0],
    ["id INT PRIMARY KEY", 1],
    ["id INT, PRIMARY KEY (id)", 1],
    ['"id" INTEGER, PRIMARY KEY ("id" DESC)', 0],
    ["a INTEGER, b INTEGER, PRIMARY KEY (a, b)", 1],
    ["id TEXT PRIMARY KEY UNIQUE", 2],
  ];
  for (const [body, count] of cases) {
    it(`${body} は ${count}`, () => {
      assert.equal(autoIndexCount(body), count);
    });
  }
});

/** 文の種類ごとの見積もり。a は 10 行で索引 2、b は 3 行で索引 0 から始める */
const PRIOR =
  "CREATE TABLE a (id TEXT PRIMARY KEY, x TEXT); CREATE INDEX a_x ON a (x); CREATE TABLE b (id INTEGER PRIMARY KEY, x TEXT);";
type Row = [kind: Kind, rows: number, detail: string];
const SCHEMA_ONLY: Row = ["schema", 0, ""];
const BY_KIND: [sql: string, statements: Row[]][] = [
  ["CREATE TABLE c AS SELECT * FROM a;", [["unknown", 0, "CREATE TABLE … AS"]]],
  [
    "CREATE TABLE IF NOT EXISTS a (id TEXT UNIQUE, y TEXT UNIQUE, z TEXT UNIQUE); UPDATE a SET x = 1;",
    [SCHEMA_ONLY, ["update", 30, "a 10 行 × (1 + 索引 2)"]],
  ],
  [
    "CREATE TABLE a (id INTEGER); UPDATE a SET x = 1;",
    [SCHEMA_ONLY, ["update", 0, "a 0 行 × (1 + 索引 0)"]],
  ],
  [
    "CREATE TEMP TABLE c (id TEXT PRIMARY KEY); INSERT INTO c VALUES (1);",
    [SCHEMA_ONLY, ["insert-values", 2, "VALUES 1 行 × (1 + 索引 1)"]],
  ],
  [
    "CREATE INDEX IF NOT EXISTS a_x ON a (x); UPDATE a SET x = 1;",
    [
      ["create-index", 0, "同じ名前の索引がある（作らない）"],
      ["update", 30, "a 10 行 × (1 + 索引 2)"],
    ],
  ],
  [
    "CREATE UNIQUE INDEX b_x ON b (x); UPDATE b SET x = 1;",
    [
      ["create-index", 3, "b 3 行"],
      ["update", 6, "b 3 行 × (1 + 索引 1)"],
    ],
  ],
  ["DROP INDEX a_x; UPDATE a SET x = 1;", [SCHEMA_ONLY, ["update", 20, "a 10 行 × (1 + 索引 1)"]]],
  ["DROP INDEX IF EXISTS nope;", [SCHEMA_ONLY]],
  [
    "DROP TABLE IF EXISTS a; CREATE INDEX IF NOT EXISTS a_x ON b (x);",
    [SCHEMA_ONLY, ["create-index", 3, "b 3 行"]],
  ],
  ["ALTER TABLE a RENAME COLUMN x TO y;", [SCHEMA_ONLY]],
  ["ALTER TABLE a DROP COLUMN x;", [SCHEMA_ONLY]],
  ["ALTER TABLE a ALTER COLUMN x TEXT;", [["unknown", 0, ""]]],
  [
    "ALTER TABLE a RENAME TO c; UPDATE c SET x = 1; DROP INDEX a_x; UPDATE c SET x = 1;",
    [
      ["rename", 0, "a → c"],
      ["update", 30, "c 10 行 × (1 + 索引 2)"],
      SCHEMA_ONLY,
      ["update", 20, "c 10 行 × (1 + 索引 1)"],
    ],
  ],
  [
    "ALTER TABLE a RENAME TO b; UPDATE b SET x = 1;",
    [
      ["rename", 0, "a → b"],
      ["update", 30, "b 10 行 × (1 + 索引 2)"],
    ],
  ],
  [
    "INSERT INTO a DEFAULT VALUES; UPDATE a SET x = 1;",
    [
      ["insert-values", 3, "DEFAULT VALUES 1 行 × (1 + 索引 2)"],
      ["update", 33, "a 11 行 × (1 + 索引 2)"],
    ],
  ],
  [
    "INSERT INTO a AS t (id, x) VALUES (1, 2), (3, 4) ON CONFLICT (id) DO UPDATE SET x = 1;",
    [["insert-values", 6, "VALUES 2 行 × (1 + 索引 2)"]],
  ],
  [
    "INSERT OR IGNORE INTO a (id) VALUES (1);",
    [["insert-values", 3, "VALUES 1 行 × (1 + 索引 2)"]],
  ],
  ["REPLACE INTO a (id, x) VALUES (1, 2);", [["insert-values", 3, "VALUES 1 行 × (1 + 索引 2)"]]],
  [
    "INSERT INTO a (id) SELECT id FROM b; UPDATE a SET x = 1;",
    [
      ["insert-select", 9, "b 3 行 × (1 + 索引 2) → a"],
      ["update", 39, "a 13 行 × (1 + 索引 2)"],
    ],
  ],
  ["INSERT INTO a SELECT 1, 2;", [["unknown", 0, "元の表が分からない"]]],
  [
    "INSERT INTO a (id) WITH c AS (SELECT 1) SELECT * FROM c;",
    [["unknown", 0, "元の表が分からない"]],
  ],
  ["WITH c AS (SELECT 1) INSERT INTO a SELECT * FROM c;", [["unknown", 0, ""]]],
  ["UPDATE OR IGNORE a SET x = 1;", [["update", 30, "a 10 行 × (1 + 索引 2)"]]],
  ['UPDATE main."A" SET x = 1;', [["update", 30, "a 10 行 × (1 + 索引 2)"]]],
  [
    "DELETE FROM a WHERE id = 1; INSERT INTO a VALUES (1, 2); UPDATE a SET x = 1;",
    [
      ["delete", 30, "a 10 行 × (1 + 索引 2)"],
      ["insert-values", 3, "VALUES 1 行 × (1 + 索引 2)"],
      ["update", 3, "a 1 行 × (1 + 索引 2)"],
    ],
  ],
];

describe("estimate", () => {
  it("作り直し・索引・UPDATE・列を足す・VALUES を、決まった値で数える", () => {
    const e = ok(estimate(REBUILD, [INIT], rows({ logs: 100, items: 40 })));
    assert.deepEqual(
      e.statements.map((s) => [s.kind, s.rows]),
      [
        ["schema", 0], // CREATE TABLE logs_next（主キーの索引 1 つ）
        ["insert-select", 200], // logs 100 行 × (1 + 1)。WHERE は見ない
        ["schema", 0], // DROP TABLE logs
        ["rename", 0], // logs_next → logs
        ["create-index", 100], // logs 100 行
        ["update", 120], // items 40 行 × (1 + UNIQUE と items_note の 2)
        ["add-column", 0],
        ["insert-values", 6], // 2 組 × (1 + 2)
      ],
    );
    assert.equal(e.total, 426);
    assert.equal(e.unknown, 0);
    assert.equal(e.statements[1]!.detail, "logs 100 行 × (1 + 索引 1) → logs_next");
  });

  it("列を足すだけのファイルは 0 行（行数を渡さなくてよい）", () => {
    const e = ok(estimate(COLUMNS, [INIT, REBUILD], new Map()));
    assert.equal(e.total, 0);
    assert.deepEqual(
      e.statements.map((s) => s.kind),
      ["add-column", "add-column"],
    );
  });

  it("前のマイグレーションで作った索引が UPDATE の見積もりに入る", () => {
    const sql = "UPDATE logs SET at = 0 WHERE at IS NULL;";
    // 0001 だけ: 主キー・logs_at の 2 つ。0002 の後: 作り直した主キー・作り直した logs_at の 2 つ
    assert.equal(ok(estimate(sql, [INIT], rows({ logs: 10 }))).total, 30);
    assert.equal(ok(estimate(sql, [INIT, REBUILD], rows({ logs: 10 }))).total, 30);
    // 前のマイグレーションが無ければ索引は 0
    assert.equal(ok(estimate(sql, [], rows({ logs: 10 }))).total, 10);
    // DROP INDEX で消した索引は数えない（tmp は INTEGER の 1 列の主キーで、索引 0）
    assert.equal(ok(estimate("UPDATE tmp SET x = 1;", [INIT], rows({ tmp: 7 }))).total, 7);
  });

  it("DELETE は消す行と索引を数え、以後の行数を 0 にする", () => {
    const e = ok(
      estimate(
        "DELETE FROM items; CREATE INDEX items_x ON items (name);",
        [INIT],
        rows({ items: 5 }),
      ),
    );
    assert.deepEqual(
      e.statements.map((s) => s.rows),
      [15, 0],
    );
  });

  it("行数を渡していない表があると誤りにし、表の名前を返す", () => {
    const e = estimate(REBUILD, [INIT], rows({ logs: 100 }));
    assert.deepEqual(e, { ok: false, missing: ["items"] });
    assert.deepEqual(estimate(REBUILD, [INIT], new Map()), {
      ok: false,
      missing: ["items", "logs"],
    });
  });

  it("このファイルで作った表は行数を求めない", () => {
    const sql =
      "CREATE TABLE a (x TEXT UNIQUE); INSERT INTO a VALUES ('1'), ('2'); UPDATE a SET x = '3';";
    assert.equal(ok(estimate(sql, [], new Map())).total, 8); // 2 × 2 + 2 × 2
  });

  it("数えられない文は止めずに出し、合計に入れない", () => {
    const e = ok(
      estimate("PRAGMA optimize; UPDATE items SET note = '';", [INIT], rows({ items: 1 })),
    );
    assert.equal(e.unknown, 1);
    assert.equal(e.total, 3);
    assert.equal(e.statements[0]!.kind, "unknown");
  });

  it("VIEW・TRIGGER を作る・消す文は 0 行と数え、数えられない文にしない", () => {
    const trigger = "TRIGGER t AFTER INSERT ON items BEGIN DELETE FROM logs; END;";
    const sql = [
      "CREATE VIEW v AS SELECT id FROM items;",
      "CREATE TEMP VIEW v AS SELECT id FROM items;",
      "CREATE TEMPORARY VIEW v AS SELECT id FROM items;",
      `CREATE ${trigger}`,
      `CREATE TEMP ${trigger}`,
      `create temporary ${trigger}`,
      "DROP VIEW v;",
      "DROP TRIGGER IF EXISTS t;",
    ];
    const e = ok(estimate(sql.join("\n"), [INIT], new Map()));
    assert.deepEqual(
      e.statements.map((s) => [s.kind, s.rows]),
      sql.map(() => ["schema", 0]),
    );
    assert.equal(e.unknown, 0);
  });

  it("INSERT … WITH … SELECT は、CTE でない最初の FROM の表を元にする", () => {
    const sql =
      "CREATE TABLE r (id TEXT PRIMARY KEY); INSERT INTO r (id) WITH c AS (SELECT id FROM logs) SELECT id FROM c;";
    const e = ok(estimate(sql, [INIT], rows({ logs: 4 })));
    assert.equal(e.total, 8);
  });

  for (const [sql, statements] of BY_KIND) {
    it(sql, () => {
      const e = ok(estimate(sql, [PRIOR], rows({ a: 10, b: 3 })));
      assert.deepEqual(
        e.statements.map((s) => [s.kind, s.rows, s.detail]),
        statements,
      );
    });
  }

  it("前のマイグレーションでは、数える文を読み飛ばし、出てきた表を覚えない", () => {
    const counted = "INSERT INTO q SELECT * FROM r; UPDATE a SET x = 1; DELETE FROM a;";
    assert.deepEqual([...loadSchema([PRIOR, counted]).tables.keys()], ["a", "b"]);
  });

  it("今ある migrations/0025_repository.sql を、適当な行数で数えられない文なしに見積もれる", () => {
    const files = readdirSync(MIGRATIONS);
    const prior = priorMigrations(files, "0025_repository.sql").map((f) =>
      read(new URL(f, MIGRATIONS)),
    );
    const sql = read(new URL("0025_repository.sql", MIGRATIONS));
    const first = estimate(sql, prior, new Map());
    assert.equal(first.ok, false);
    const missing = first.ok ? [] : first.missing;
    assert.ok(missing.includes("runs") && missing.includes("github_events"));
    const e = ok(estimate(sql, prior, new Map(missing.map((t) => [t, 10] as const))));
    assert.equal(e.unknown, 0);
    assert.ok(e.total > 0);
    // 作り直す 6 つの表は、写す行 × (1 + 主キーの索引 1)
    const copies = e.statements.filter((s) => s.kind === "insert-select");
    assert.equal(copies.length, 6);
    assert.ok(copies.every((s) => s.rows === 20));
  });
});

describe("空の D1（--empty）", () => {
  it("行数が渡されていない表を 0 行と数え、渡された行数はそのまま使う", () => {
    const later = read(new URL("next/0004_later.sql", FIXTURES));
    const prior = priorMigrations(readdirSync(SCHEMA), "next/0004_later.sql").map((f) =>
      read(new URL(f, SCHEMA)),
    );
    assert.deepEqual(estimate(later, prior, rows({})), { ok: false, missing: ["logs", "tmp"] });
    assert.equal(ok(estimateEmpty(later, prior, rows({}))).total, 0);
    // UPDATE logs 100 行 × (1 + 2)
    assert.equal(ok(estimateEmpty(later, prior, rows({ logs: 100 }))).total, 300);
  });
});

describe("別の置き場のマイグレーション（--schema-dir）", () => {
  it("前のマイグレーションを別のディレクトリから読んで見積もる", () => {
    const prior = priorMigrations(readdirSync(SCHEMA), "next/0004_later.sql").map((f) =>
      read(new URL(f, SCHEMA)),
    );
    assert.equal(prior.length, 3);
    const e = ok(
      estimate(read(new URL("next/0004_later.sql", FIXTURES)), prior, rows({ tmp: 5, logs: 100 })),
    );
    // DELETE tmp 5 行 × (1 + 0)・UPDATE logs 100 行 × (1 + 2)・PRAGMA は数えられない
    assert.deepEqual(
      e.statements.map((s) => [s.kind, s.rows]),
      [
        ["delete", 5],
        ["update", 300],
        ["unknown", 0],
      ],
    );
    assert.equal(e.total, 305);
    assert.equal(e.unknown, 1);
  });
});

describe("priorMigrations", () => {
  it("番号が小さいものを古い順に返す", () => {
    const files = ["0003_c.sql", "0001_a.sql", "README.md", "0002_b.sql", "0010_x.sql"];
    assert.deepEqual(priorMigrations(files, "migrations-next/0003_c.sql"), [
      "0001_a.sql",
      "0002_b.sql",
    ]);
    assert.throws(() => priorMigrations(files, "x.sql"), /マイグレーションの名前/u);
  });

  it("14 桁の番号は、4 桁の後に、時刻の順で並べる", () => {
    const files = [
      "20270102000000_d.sql",
      "20270101084501_c.sql",
      "0089_a.sql",
      "20270101084500_b.sql",
      "0088_z.sql",
    ];
    assert.deepEqual(priorMigrations(files, "migrations/20270102000000_d.sql"), [
      "0088_z.sql",
      "0089_a.sql",
      "20270101084500_b.sql",
      "20270101084501_c.sql",
    ]);
    assert.deepEqual(priorMigrations(files, "0089_a.sql"), ["0088_z.sql"]);
  });
});

describe("行数の入力", () => {
  it("--rows-file（wrangler の --json の出力）を読む", () => {
    const counts = rowsOfWranglerCounts(read(new URL("counts.json", FIXTURES)));
    assert.deepEqual(
      [...counts],
      [
        ["items", 40],
        ["logs", 100],
      ],
    );
    assert.throws(
      () => rowsOfWranglerCounts('[{"results":[{"name":"a","n":-1}]}]'),
      /0 以上の整数/u,
    );
    assert.throws(() => rowsOfWranglerCounts('[{"results":[{"name":"a;b","n":1}]}]'), /表の名前/u);
  });

  it("wrangler の出力は、JSON の前の文を飛ばし、文ごとの結果をつなぐ。JSON・results が無ければ落とす", () => {
    const out = `wrangler の知らせ\n${JSON.stringify([
      { results: [{ name: "a", n: 1 }], success: true },
      { results: [{ name: "b", n: 2 }], success: true },
    ])}`;
    assert.deepEqual(
      [...rowsOfWranglerCounts(out)],
      [
        ["a", 1],
        ["b", 2],
      ],
    );
    assert.throws(() => rowsOfWranglerCounts("error"), /JSON/u);
    assert.throws(() => rowsOfWranglerCounts("[{}]"), /results/u);
  });

  it("--rows の 表=行数 を読む", () => {
    assert.deepEqual(parseRowsArg("Runs=1234"), ["runs", 1234]);
    assert.throws(() => parseRowsArg("runs"), /表=行数/u);
    assert.throws(() => parseRowsArg("runs=-1"), /表=行数/u);
  });

  it("引数を読む", () => {
    assert.deepEqual(
      parseArgs([
        "migrations-next/0026_x.sql",
        "--rows",
        "runs=1",
        "--rows-file",
        "c.json",
        "--remaining",
        "80000",
        "--schema-dir",
        "migrations",
      ]),
      {
        file: "migrations-next/0026_x.sql",
        schemaDir: "migrations",
        rows: [["runs", 1]],
        rowsFiles: ["c.json"],
        remaining: 80000,
        empty: false,
      },
    );
    assert.equal(parseArgs(["a.sql", "--empty"]).empty, true);
    assert.throws(() => parseArgs([]), /使い方/u);
    assert.throws(() => parseArgs(["a.sql", "--remaining", "x"]), /--remaining/u);
    assert.throws(() => parseArgs(["a.sql", "--nope"]), /知らない引数/u);
    assert.throws(() => parseArgs(["a.sql", "b.sql"]), /1 つだけ/u);
    assert.deepEqual(parseArgs(["a.sql", "--rows", "a=1", "--rows", "b=2"]).rows, [
      ["a", 1],
      ["b", 2],
    ]);
  });
});

describe("renderReport", () => {
  const e = estimate(REBUILD, [INIT], rows({ logs: 100, items: 40 }));

  it("合計が残りを超えたら終わりの値を 0 以外にし、分けて当てる旨を出す", () => {
    const over = renderReport("x.sql", e, 400);
    assert.equal(over.exitCode, 2);
    assert.match(over.text, /合計: 426 行/u);
    assert.match(over.text, /分けて/u);
    const fits = renderReport("x.sql", e, 426);
    assert.equal(fits.exitCode, 0);
    assert.match(fits.text, /収まる/u);
  });

  it("行数が渡されていない表は誤り（終わりの値 1）", () => {
    const r = renderReport("x.sql", { ok: false, missing: ["runs"] }, undefined);
    assert.equal(r.exitCode, 1);
    assert.match(r.text, /runs/u);
  });

  it("文の全体: 行の並び・桁ぞろえ・数えられない文・説明の無い文", () => {
    const mixed: Estimate = {
      ok: true,
      total: 12345,
      unknown: 1,
      statements: [
        { index: 1, kind: "schema", rows: 0, detail: "", head: "CREATE TABLE a (id TEXT)" },
        { index: 2, kind: "unknown", rows: 0, detail: "使わない説明", head: "VACUUM" },
        { index: 10, kind: "delete", rows: 12345, detail: "a 12345 行", head: "DELETE FROM a" },
      ],
    };
    const body = [
      "見積もり（上限寄り。WHERE は見ず、表のすべての行を数える）: x.sql",
      "  1      0  CREATE TABLE a (id TEXT)",
      "  2      ?  VACUUM  （数えられない文）",
      " 10  12345  DELETE FROM a  （a 12345 行）",
      "合計: 12345 行（索引の行を含む）",
      "数えられない文: 1（合計に入れていない。手で確かめる）",
    ];
    for (const [remaining, exitCode, last] of [
      [
        12344,
        2,
        "1 日の残り 12344 行を超える。ファイルを分けて、日をまたいで（0 時 UTC の後に）当てる。",
      ],
      [12346, 0, "1 日の残り 12346 行に収まる（残り 1 行）。"],
      [
        undefined,
        0,
        "--remaining で 1 日の残り（無料枠は 1 日 100000 行から今日の書き込みを引いた値）を渡すと比べる。",
      ],
    ] as const) {
      assert.deepEqual(renderReport("x.sql", mixed, remaining), {
        text: [...body, last].join("\n"),
        exitCode,
      });
    }
  });

  it("数えられない文が無ければ件数の行を出さず、行数の欄は 4 桁より狭めない", () => {
    const small: Estimate = {
      ok: true,
      total: 7,
      unknown: 0,
      statements: [{ index: 1, kind: "delete", rows: 7, detail: "a 7 行", head: "DELETE FROM a" }],
    };
    assert.deepEqual(renderReport("x.sql", small, 7), {
      text: [
        "見積もり（上限寄り。WHERE は見ず、表のすべての行を数える）: x.sql",
        "  1     7  DELETE FROM a  （a 7 行）",
        "合計: 7 行（索引の行を含む）",
        "1 日の残り 7 行に収まる（残り 0 行）。",
      ].join("\n"),
      exitCode: 0,
    });
  });
});

describe("道具はつながない", () => {
  it("fetch・child_process を使わない", () => {
    for (const f of ["d1-writes.ts", "sql-statements.ts", "estimate-d1-writes.ts"]) {
      const src = read(new URL(`../../scripts/${f}`, import.meta.url));
      assert.doesNotMatch(src, /\bfetch\s*\(|child_process/u, f);
    }
  });
});

describe("行数を取る手順", () => {
  // wrangler の `--remote --file` は取り込み（import）の API を使い、SELECT の行を返さない。
  // `--command` で流したときだけ、--rows-file に渡せる行（name と n）が返る。
  it("文書のコマンドは --file ではなく --command で流す", () => {
    for (const f of [
      "docs/runbooks/setup.md",
      "docs/runbooks/live.md",
      "queries/table-row-counts.sql",
    ]) {
      const src = read(new URL(`../../${f}`, import.meta.url));
      assert.match(src, /--json --command="\$\(cat queries\/table-row-counts\.sql\)"/u, f);
      assert.doesNotMatch(src, /--file[= ]queries\/table-row-counts\.sql/u, f);
      // 中身が「--」で始まるので、`--command "..."` だと wrangler が引数と読み違える
      assert.doesNotMatch(src, /--command "\$\(cat queries\/table-row-counts\.sql\)"/u, f);
    }
  });

  // D1 は compound SELECT を 5 つまでしか受けない（6 つめで too many terms in compound SELECT）。
  // 表ごとに 1 文にすれば、表を足しても上限に当たらない
  it("行数の問い合わせは UNION でつながず、表ごとに 1 文にする", () => {
    const sql = read(new URL("../../queries/table-row-counts.sql", import.meta.url));
    const body = sql
      .split("\n")
      .filter((l) => !l.startsWith("--"))
      .join("\n");
    assert.doesNotMatch(body, /\bUNION\b/iu);
    const statements = body.split(";").filter((s) => s.trim() !== "");
    assert.ok(statements.length > 0);
    for (const s of statements)
      assert.match(s, /^\s*SELECT '\w+' AS name, COUNT\(\*\) AS n FROM \w+\s*$/u);
  });

  // 抜けていると、版を配る途中の見積もりで初めて落ちる（0.21.0 の 0050）。0045 までは本番に当て終わっている
  it("0046 から後のマイグレーションの見積もりに要る表を、どれも数える", () => {
    const sql = read(new URL("../../queries/table-row-counts.sql", import.meta.url));
    const counted = new Map([...sql.matchAll(/ FROM (\w+);/gu)].map((m) => [m[1] ?? "", 1]));
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql"));
    const targets = files.filter((f) => f >= "0046");
    assert.ok(targets.length > 0);
    for (const f of targets) {
      const prior = priorMigrations(files, f).map((p) => read(new URL(p, MIGRATIONS)));
      const e = estimate(read(new URL(f, MIGRATIONS)), prior, counted);
      assert.deepEqual(e.ok ? [] : e.missing, [], f);
    }
  });
});
