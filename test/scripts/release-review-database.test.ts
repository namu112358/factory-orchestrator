import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { changesOf, MARKER, type Migration, reviewComment } from "../../scripts/release-review.ts";

describe("DB の変更の一覧", () => {
  it("今あるデータを消す・書き換える文を読む", () => {
    const cases: [string, string][] = [
      ["DROP TABLE IF EXISTS a", "表 a を消す"],
      ["alter table a\n  drop column b", "表 a の列 b を消す"],
      ["DELETE FROM main.a WHERE x = 1", "表 a の行を消す"],
      ['UPDATE OR IGNORE "a b" SET x = 1', "表 a b の行を書き換える"],
      ["REPLACE INTO a VALUES (1)", "表 a に行を入れる（重なる行は置き換える）"],
      ["INSERT OR REPLACE INTO a(x) VALUES (1)", "表 a に行を入れる（重なる行は置き換える）"],
      [
        "INSERT INTO a (x) VALUES (1) ON CONFLICT (x)DO /* c */ UPDATE SET x = 2",
        "表 a に行を入れる（重なる行は書き換える）",
      ],
    ];
    for (const [sql, what] of cases)
      assert.deepEqual(changesOf(sql), [{ data: "消える", what }], sql);
  });

  it("データの消えない文を読む。文字列と注釈の中の語には、引かれない", () => {
    const cases: [string, string][] = [
      ["CREATE TABLE IF NOT EXISTS a (x TEXT DEFAULT 'DROP TABLE b;')", "表 a を作る"],
      ["CREATE UNIQUE INDEX i ON a (x)", "表 a に索引 i を作る"],
      ["CREATE VIEW v AS WITH r AS (SELECT 1) SELECT * FROM r", "ビュー v を作る"],
      [
        "CREATE TRIGGER g AFTER DELETE ON a BEGIN DELETE FROM b; UPDATE c SET x = 1; END",
        "トリガー g を作る（当てた後の、表 a への書き込みで動く）",
      ],
      ["ALTER TABLE a ADD COLUMN b TEXT -- DELETE FROM a", "表 a に列 b を足す"],
      ["ALTER TABLE a RENAME TO b", "表 a の名前を b に変える"],
      ["ALTER TABLE a RENAME COLUMN b TO c", "表 a の列 b の名前を変える"],
      ["DROP INDEX main . [i x]", "索引 i x を消す"],
      ["CREATE TABLE 日本(x)", "表 日本 を作る"],
      ["DROP VIEW IF EXISTS v", "ビュー v を消す"],
      ["DROP TRIGGER g", "トリガー g を消す"],
    ];
    for (const [sql, what] of cases)
      assert.deepEqual(changesOf(sql), [{ data: "消えない", what }], sql);
  });

  it("読めない文は「分からない」にする", () => {
    for (const sql of [
      "WITH r AS (SELECT 1) DELETE FROM a",
      "PRAGMA foreign_keys = OFF",
      "DROP TABLE IF EXISTS 'a'",
      "CREATE TABLE IF NOT EXISTS 'a' (x)",
      "ALTER TABLE a DROP CONSTRAINT b",
      "CREATE TRIGGER g AFTER DELETE ON a BEGIN DELETE FROM b",
      "CREATE TABLEX a (x)",
      "CREATE TABLE a.b.c (x)",
    ])
      assert.deepEqual(
        changesOf(sql).map((c) => c.data),
        ["分からない"],
        sql,
      );
  });

  it("表の作り直しは、行を写していても、消える側に「作り直す」と出す", () => {
    const sql = `CREATE TABLE a_next (x);
      INSERT INTO a_next SELECT x FROM a;
      DROP TABLE a;
      ALTER TABLE a_next RENAME TO "A";`;
    const lost = changesOf(sql).filter((c) => c.data === "消える");
    assert.deepEqual(lost, [{ data: "消える", what: "表 a を作り直す（元の表は消す）" }]);
  });

  type Row = readonly [file: string, sql: string, pull?: number];
  const read = (rows: readonly Row[]): Migration[] =>
    rows.map(([file, sql, pull]) => ({ file, pull, changes: changesOf(sql) }));
  const shownRows = (migrations: readonly Migration[]) =>
    reviewComment([], "o/r", 0, migrations)
      .split("\n")
      .filter((line) => /^- .+\.sql（/u.test(line));

  it("見出しのすぐ後に出し、消える・分からない・消えないを言葉で分け、両方あれば両方を書く", () => {
    const migrations = read([
      ["1.sql", "ALTER TABLE a ADD COLUMN b TEXT", 5],
      ["2.sql", "CREATE TABLE c (x); DROP TABLE a"],
      ["3.sql", "PRAGMA x; CREATE TABLE d (x)", 6],
      ["4.sql", "DELETE FROM a; PRAGMA x", 7],
      ["5.sql", "-- 注釈だけ", 8],
      ["6.sql", "CREATE TABLE d (x); INSERT INTO d VALUES (1); INSERT INTO a VALUES (1)", 9],
    ]);
    assert.deepEqual(shownRows(migrations), [
      "- 消えるデータは無い — 1.sql（#5）: 表 a に列 b を足す",
      "- ⚠️ **消える・書き換わる** — 2.sql（PR の番号なし）: 表 a を消す、表 c を作る",
      "- ❓ **分からない** — 3.sql（#6）: 読み取れない文「PRAGMA x」、表 d を作る",
      "- ⚠️ **消える・書き換わる**（ほかに、**分からない**文もある） — 4.sql（#7）: 表 a の行を消す、読み取れない文「PRAGMA x」",
      "- ❓ **分からない** — 5.sql（#8）: SQL の文が無い",
      "- ❓ **分からない** — 6.sql（#9）: 表 a に行を入れる（表の制約とトリガーの働きまでは見ていない）、表 d を作る、表 d に行を入れる",
    ]);
    const text = reviewComment([], "o/r", 0, migrations);
    assert.ok(text.startsWith(`${MARKER}\n## 配る前に見る変更\n\nDB の変更が 6 件あります`));
    assert.match(text, /書き換わる 2 件、分からない 4 件/u);
    assert.ok(text.indexOf("5.sql（#8）") < text.indexOf("マージの前に聞いてほしかった"));
  });

  it("変更が無いときと、一覧を作れなかったときを分けて書く", () => {
    const [none, failed] = [reviewComment([], "o/r", 0, []), reviewComment([], "o/r")];
    assert.match(none, /DB の変更はありません/u);
    assert.doesNotMatch(none, /作れませんでした/u);
    assert.match(failed, /DB の変更の一覧を作れませんでした/u);
    assert.doesNotMatch(failed, /DB の変更はありません/u);
  });

  it("SQL とファイルの名前の書式・HTML・人への知らせを働かせず、1 行に収める", () => {
    const sql = 'DROP TABLE "@someone\n| <img>"; PRAGMA [@x](y)';
    const [line, ...others] = shownRows(read([["1_<b>@x|y.sql", sql, 1]]));
    assert.deepEqual(others, []);
    assert.doesNotMatch(line!, /@someone|@x|[^\\]<|[^\\]\[/u);
  });

  it("字数の上限に収まるまで、消えないファイルから縮め、ファイル・PR・消えるかは落とさない", () => {
    const numbers = Array.from({ length: 60 }, (_, i) => i);
    const adds = numbers.map((i) => `ALTER TABLE wide ADD COLUMN c${i} TEXT;`).join("");
    const sqlOf = (i: number) => (i === 59 ? `${adds}DROP TABLE gone;` : adds);
    const migrations = read(numbers.map((i) => [`${1000 + i}.sql`, sqlOf(i), 2000 + i]));
    const body = `区分: 小さい — ${"あ".repeat(300)}`;
    const one = {
      title: "題",
      undo: { result: "戻せる", migration: false },
      policy: "なし",
    } as const;
    const pulls = Array.from({ length: 300 }, (_, i) => ({ ...one, body, number: 5000 + i }));
    const text = reviewComment(pulls, "o/r", 0, migrations);
    assert.ok(text.length <= 65_000, `${text.length} 字`);
    for (const { number } of pulls) assert.ok(text.includes(`#${number}（戻せる）`), `#${number}`);
    for (const i of numbers.slice(0, 59))
      assert.ok(text.includes(`- 消えるデータは無い — ${1000 + i}.sql（#${2000 + i}）`));
    assert.ok(text.includes("⚠️ **消える・書き換わる** — 1059.sql（#2059）: 表 gone を消す、"));
    assert.ok(text.includes("（長いので文の数だけ）60 文"));
  });
});

describe("DB の変更の一覧の INSERT", () => {
  const INSERTS = [
    "INSERT INTO a (x) VALUES (1)",
    "INSERT OR IGNORE INTO a VALUES ('DO UPDATE')",
    "INSERT INTO a (x) VALUES (1) ON CONFLICT (x) DO NOTHING",
  ];

  it("同じファイルで前に作った表への INSERT は「消えない」にする", () => {
    for (const insert of INSERTS)
      assert.deepEqual(
        changesOf(`CREATE TABLE "A" (x); CREATE TABLE b (x); ${insert}`).at(-1),
        { data: "消えない", what: "表 a に行を入れる" },
        insert,
      );
  });

  it("今あるデータに響かないと言い切れない表への INSERT は「分からない」にする", () => {
    const unknown = {
      data: "分からない",
      what: "表 a に行を入れる（表の制約とトリガーの働きまでは見ていない）",
    };
    const befores = [
      "",
      "CREATE TABLE b (x);",
      "CREATE TABLE IF NOT EXISTS a (x);",
      "CREATE TABLE a (x); CREATE TRIGGER g AFTER INSERT ON a BEGIN DELETE FROM b; END;",
      "CREATE TABLE a (x); ALTER TABLE a RENAME TO c; ALTER TABLE b RENAME TO a;",
    ];
    for (const sql of [...INSERTS, ...befores.map((before) => `${before}${INSERTS[0]}`)])
      assert.deepEqual(changesOf(sql).at(-1), unknown, sql);
    assert.deepEqual(changesOf(`${INSERTS[0]}; CREATE TABLE a (x)`)[0], unknown);
  });
});
