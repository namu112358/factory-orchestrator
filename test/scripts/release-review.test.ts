import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  addedMigrations,
  changesOf,
  lastTag,
  MARKER,
  type Migration,
  pullNumbers,
  reviewComment,
  type Undo,
  undoOf,
  writeReview,
} from "../../scripts/release-review.ts";
import {
  approvalOutput,
  approvalReason,
  KINDS,
  type PassedPolicy,
} from "../../src/flow/core/change-class.ts";
import { APPROVAL_CHECK_NAME, ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";

const OK: Undo = { result: "戻せる", migration: false };
const POLICY = "0f8fad5b-d9cb-469f-a165-70867728950e";

it("pullNumbers は、題の終わりの番号だけを、重ねずに読む", () => {
  assert.deepEqual(
    pullNumbers(["feat: a (#12)\n\nRefs #3", "fix: #5 を直す (#13)", "docs: 番号なし", "b (#12)"]),
    [12, 13],
  );
});

it("lastTag は、release-please の台帳の版に v を付ける", () => {
  assert.match(lastTag(), /^v\d+\.\d+\.\d+$/u);
});

const pull = (number: number, line: string) => ({
  number,
  title: `題${number}`,
  body: line,
  undo: OK,
  policy: "なし" as const,
});

it("「重いが取り消せる」を、上限の長さの理由ごと、「リスクが高い」の次に畳まずに出す", () => {
  const heads = ["配る前に見る。", "配る前に見る。D1 に表を足す。"];
  const reasons = heads.map((head) => head.padEnd(200, "あ"));
  const text = reviewComment(
    [
      pull(1, "区分: 費用が増える — x"),
      pull(2, "区分: リスクが高い — x"),
      ...reasons.map((reason, i) => pull(3 + i, `区分: 重いが取り消せる — ${reason}`)),
      pull(5, "区分: 小さい — x"),
    ],
    "o/r",
  );
  const shown = text.split("<details>")[0]!;
  const under = shown.split("### 重いが取り消せる変更（2 件）")[1]!.split("### ")[0]!;
  for (const [i, reason] of reasons.entries())
    assert.ok(under.includes(`| #${3 + i} | 題${3 + i} | ${reason} |`));
  assert.ok(shown.indexOf("### リスクが高い") < shown.indexOf("### 重いが取り消せる"));
  assert.ok(shown.indexOf("### 重いが取り消せる") < shown.indexOf("### 費用が増える"));
});

it("取り消しの PR の理由（classify.md の例の形）を、自律型では待たせず（慎重型では待つ）、最初の畳みより前に出す", () => {
  const guide = readFileSync(new URL("../../docs/jobs/classify.md", import.meta.url), "utf8");
  const line = /`(区分: 大きい — #123 の取り消し。[^`]+)`/u.exec(guide)?.[1];
  assert.ok(line);
  for (const mode of ["high-risk", "irreversible", "hotl"] as const)
    assert.equal(approvalReason(line, [], mode), undefined, mode);
  for (const mode of ["all", "behavior"] as const) assert.ok(approvalReason(line, [], mode), mode);
  const text = reviewComment([pull(1, "区分: 小さい — x"), pull(200, line)], "o/r");
  const shown = text.split("<details>")[0]!;
  assert.ok(shown.includes(`| #200 | 題200 | ${line.replace("区分: 大きい — ", "")} |`));
  assert.ok(!shown.includes("| #1 |"));
});

describe("reviewComment", () => {
  it("大きい変更とリスクが高い変更を畳まずに出し、残りは畳んで、どの PR も 1 回ずつ並べる", () => {
    const text = reviewComment(
      [
        pull(1, "区分: 小さい — x"),
        pull(2, "区分: 大きい — 担当者が替わる"),
        pull(3, "区分: 守りを弱める — 上限が増える"),
        pull(4, "区分: 見えないがリスクが高い — 判定が変わる"),
        pull(5, "区分なし"),
        pull(6, "区分: 変わらない — y"),
      ],
      "o/r",
    );
    assert.ok(text.startsWith(MARKER));
    const order = [
      "| #2 |",
      "| #3 |",
      "| #4 |",
      "<details>",
      "- #5（戻せる） 題5",
      "| #1 |",
      "| #6 |",
    ].map((s) => text.indexOf(s));
    assert.ok(!order.includes(-1));
    assert.deepEqual(
      order,
      order.toSorted((a, b) => a - b),
    );
    assert.equal(text.match(/\[止めるべきだった\]\(/gu)?.length, 6);
  });

  it("どの区分の PR も 1 回だけ出し、「費用が増える」は件数つきの見出しの下に畳まずに出す", () => {
    const pulls = KINDS.map((kind, i) => pull(11 + i, `区分: ${kind} — 理由`));
    const text = reviewComment(pulls, "o/r");
    for (const { number } of pulls)
      assert.equal(text.split(`| #${number} |`).length, 2, `#${number}`);
    const cost = 11 + KINDS.indexOf("費用が増える");
    const under = text.split("\n\n### 費用が増える変更（1 件）\n\n")[1]?.split("\n\n")[0];
    assert.ok(under?.includes(`| #${cost} |`));
    assert.ok(text.indexOf("### リスクが高い変更") < text.indexOf("### 費用が増える変更"));
    assert.ok(text.indexOf(`| #${cost} |`) < text.indexOf("<details>"));
  });

  it("コメントの字数の上限に収まるまで、軽い区分から番号だけにし、どの PR の番号も落とさない", () => {
    const many = (count: number, reason: string) =>
      ["大きい", "小さい", "変わらない"].flatMap((kind, k) =>
        Array.from({ length: count }, (_, i) =>
          pull(1000 * (k + 1) + i, `区分: ${kind} — ${reason}`),
        ),
      );
    for (const pulls of [many(100, "あ".repeat(100)), many(300, "あ".repeat(300))]) {
      const text = reviewComment(pulls, "o/r");
      assert.ok(text.length <= 65_000, `${text.length} 字`);
      for (const { number } of pulls) assert.match(text, new RegExp(`#${number}\\b`, "u"));
    }
    const text = reviewComment(many(100, "あ".repeat(100)), "o/r");
    assert.ok(text.includes("| #1000 |"));
    assert.ok(!text.includes("| #3000 |"));
  });

  const undos: [Undo, string][] = [
    [OK, "戻せる"],
    [{ result: "衝突する", migration: false }, "衝突する"],
    [{ result: "戻せる", migration: true }, "戻せる・D1 は戻らない"],
    [{ result: "不明", migration: false }, "不明"],
  ];

  it("取り消しの印を、表と箇条書きの PR ごとに出し、「戻せる」が示さないことを書く", () => {
    const text = reviewComment(
      undos.flatMap(([undo], i) => [
        { ...pull(10 + i, "区分: 大きい — x"), undo },
        { ...pull(20 + i, "区分なし"), undo },
      ]),
      "o/r",
    );
    for (const [i, [, word]] of undos.entries()) {
      assert.ok(text.includes(`| #${10 + i} | 題${10 + i} | x | ${word} |  | [`), word);
      assert.ok(text.includes(`- #${20 + i}（${word}） 題${20 + i} [`), word);
    }
    assert.match(text, /検査が通ることも、ほかの PR と続けて取り消せることも示しません/u);
  });

  it("長くて番号だけになった節にも取り消しの印を残し、字数の上限を超えない", () => {
    const pulls = Array.from({ length: 900 }, (_, i) => ({
      ...pull(1000 + i, `区分: 変わらない — ${"あ".repeat(300)}`),
      undo: undos[i % undos.length]![0],
    }));
    const text = reviewComment(pulls, "o/r");
    assert.ok(text.length <= 65_000, `${text.length} 字`);
    assert.ok(text.includes("（長いので番号だけ）"));
    for (const [i, { number }] of pulls.entries())
      assert.ok(text.includes(`#${number}（${undos[i % undos.length]![1]}）`), `#${number}`);
  });

  const policies: [PassedPolicy, string][] = [
    [{ id: POLICY }, `方針 ${POLICY}`],
    ["なし", ""],
    ["不明", "方針は不明"],
  ];

  it("方針の印を、表と箇条書きの PR ごとに出す", () => {
    const text = reviewComment(
      policies.flatMap(([policy], i) => [
        { ...pull(10 + i, "区分: 守りを弱める — x"), policy },
        { ...pull(20 + i, "区分なし"), policy },
      ]),
      "o/r",
    );
    for (const [i, [, word]] of policies.entries()) {
      assert.ok(text.includes(`| #${10 + i} | 題${10 + i} | x | 戻せる | ${word} | [`), word);
      const inline = word === "" ? "" : `・${word}`;
      assert.ok(text.includes(`- #${20 + i}（戻せる${inline}） 題${20 + i} [`), word);
    }
  });

  it("全部の PR に方針の印があって番号だけになった節でも、印を残し、字数の上限を超えない", () => {
    const pulls = Array.from({ length: 900 }, (_, i) => ({
      ...pull(1000 + i, `区分: 守りを弱める — ${"あ".repeat(300)}`),
      undo: { result: "戻せる", migration: true } as const,
      policy: { id: POLICY },
    }));
    const text = reviewComment(pulls, "o/r");
    assert.ok(text.length <= 65_000, `${text.length} 字`);
    assert.ok(text.includes("（長いので番号だけ）"));
    for (const { number } of pulls)
      assert.ok(text.includes(`#${number}（戻せる・D1 は戻らない・方針 ${POLICY}）`), `#${number}`);
  });

  it("大きい変更が無ければ、無いと書く", () => {
    assert.match(reviewComment([], "o/r"), /区分が「大きい」の PR はありません/u);
  });

  it("題と理由の書式・HTML・人への知らせを働かせない", () => {
    const text = reviewComment(
      [
        {
          number: 1,
          title: "a | b www.example.com",
          body: "区分: 大きい — @someone &#64;someone <img src=x> [x](https://example.com)",
          undo: OK,
          policy: "なし",
        },
      ],
      "o/r",
    );
    assert.ok(text.includes(String.raw`a \| b`));
    assert.doesNotMatch(text, /@someone|&#64;|[^\\]<img|[^\\]\[x|https:\/\/example|www\./u);
  });
});

it("「止めるべきだった」は、目的と受入条件のある雛形の、題の入った Issue の下書きを開く", () => {
  const text = reviewComment(
    [{ number: 7, title: "a", body: "", undo: OK, policy: "なし" }],
    "o/r",
  );
  const url = new URL(/\((https:[^)]+)\)/u.exec(text)![1]!);
  assert.equal(url.origin + url.pathname, "https://github.com/o/r/issues/new");
  assert.match(url.searchParams.get("title")!, /^#7 /u);
  const template = new URL(
    `../../.github/ISSUE_TEMPLATE/${url.searchParams.get("template")}`,
    import.meta.url,
  );
  assert.match(readFileSync(template, "utf8"), /^## 目的$[^]*^## 受入条件$/mu);
});

type Sent = { method: string; path: string; body: string };
const github = (over: Record<string, unknown>) => {
  const sent: Sent[] = [];
  const answers: Record<string, unknown> = {
    "/pulls?state=open": [
      { number: 8, head: { ref: "release-please--main" }, user: { login: "someone" } },
      {
        number: 9,
        head: { ref: "release-please--main" },
        user: { login: "github-actions[bot]" },
      },
    ],
    "/compare/v1.0.0...main": {
      commits: [{ sha: "0123456789", commit: { message: "feat: a (#2)" } }],
    },
    "/pulls/2": { number: 2, title: "a", body: "区分: 大きい — b" },
    "/issues/9/comments": [],
    ...over,
  };
  const fetcher = ((url: string, init: { method: string; body?: string }) => {
    const path = url.replace("https://api.github.com/repos/o/r", "");
    if (init.method !== "GET") sent.push({ method: init.method, path, body: init.body ?? "" });
    const key = Object.keys(answers).find((k) => answers[k] !== undefined && path.startsWith(k));
    if (key === undefined)
      return init.method === "GET"
        ? Promise.resolve(new Response("", { status: 404 }))
        : Promise.resolve(Response.json({}));
    return Promise.resolve(Response.json(answers[key]));
  }) as unknown as typeof fetch;
  return { sent, fetcher };
};

describe("取り消せるかを試す", () => {
  const dir = mkdtempSync(join(tmpdir(), "release-review-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", args, { cwd: repo, encoding: "utf8" }).trim();
  // 手元の署名とフックの設定に左右させない
  const author = [
    "user.name=t",
    "user.email=t@example.com",
    "commit.gpgsign=false",
    "core.hooksPath=/dev/null",
  ].flatMap((value) => ["-c", value]);
  const commit = (path: string, content: string, message: string): string => {
    writeFileSync(join(repo, path), content);
    git("add", "-A");
    git(...author, "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  mkdirSync(join(repo, "migrations"), { recursive: true });
  git("init", "-q", "-b", "main");
  commit("a.txt", "1\n", "始まり");
  const clash = commit("a.txt", "2\n", "feat: a (#1)");
  const clean = commit("b.txt", "b\n", "feat: b (#2)");
  const migration = commit("migrations/0001_x.sql", "SELECT 1;\n", "feat: c (#3)");
  const head = commit("a.txt", "3\n", "feat: d (#4)");

  it("戻せる・衝突する・マイグレーションを含むを分け、作業の木を変えない", () => {
    assert.deepEqual(undoOf(clean, head, repo), OK);
    assert.deepEqual(undoOf(clash, head, repo), { result: "衝突する", migration: false });
    assert.deepEqual(undoOf(migration, head, repo), { result: "戻せる", migration: true });
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(git("rev-parse", "HEAD"), head);
  });

  it("もう取り消してある PR は、衝突しなくても「戻せる」にせず「不明」にする", () => {
    git("checkout", "-q", "--detach");
    git("rm", "-q", "b.txt", "migrations/0001_x.sql");
    git(...author, "commit", "-qm", "revert: b と c を戻す (#7)");
    const reverted = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    assert.deepEqual(undoOf(clean, reverted, repo), { result: "不明", migration: false });
    assert.deepEqual(undoOf(migration, reverted, repo), { result: "不明", migration: true });
    assert.deepEqual(undoOf(clean, head, repo), OK);
  });

  it("commit か、その親か、比べる先が手元に無いときと、SHA の形でないときは「不明」にする", () => {
    const shallow = join(dir, "shallow");
    execFileSync("/usr/bin/git", ["clone", "-q", "--depth=1", `file://${repo}`, shallow]);
    const unknown: Undo = { result: "不明", migration: false };
    // head は手元にあるが、親が無い
    assert.deepEqual(undoOf(head, head, shallow), unknown);
    assert.deepEqual(undoOf(clean, head, shallow), unknown);
    assert.deepEqual(undoOf(clean, "0".repeat(40), repo), unknown);
    assert.deepEqual(undoOf("--output=x", head, repo), unknown);
    assert.deepEqual(undoOf(clean, head, join(dir, "none")), unknown);
  });

  it("一覧の PR ごとに、末尾の commit から試した印を書く。同じ番号の commit が 2 つあれば「不明」", async () => {
    const commits = [
      { sha: clash, commit: { message: "feat: a (#1)" } },
      { sha: clean, commit: { message: "feat: b (#2)" } },
      { sha: migration, commit: { message: "feat: c (#3)" } },
      { sha: "f".repeat(40), commit: { message: "feat: e (#5)" } },
      { sha: clean, commit: { message: "feat: f (#6)" } },
      { sha: head, commit: { message: "feat: f (#6)" } },
    ];
    const { sent, fetcher } = github({
      "/compare/v1.0.0...main": { commits },
      "/pulls/2": undefined,
      "/pulls/": { title: "題", body: "区分: 小さい — x" },
    });
    await writeReview("o/r", "v1.0.0", "t", { fetcher, cwd: repo });
    const { body } = JSON.parse(sent[0]!.body) as { body: string };
    const marks = [...body.matchAll(/^\| #(\d+) \| 題 \| x \| ([^|]+) \|/gmu)].map((m) => [
      m[1],
      m[2],
    ]);
    assert.deepEqual(marks, [
      ["1", "衝突する"],
      ["2", "戻せる"],
      ["3", "戻せる・D1 は戻らない"],
      ["5", "不明"],
      ["6", "不明"],
    ]);
  });

  git("checkout", "-q", "-b", "db");
  commit("migrations/0002_moved.sql", "CREATE TABLE moved (x);\n", "feat: 前の版 (#11)");
  git("tag", "v1.0.0");
  commit("migrations/20270101000000_new.sql", "CREATE TABLE a (x);\n", "feat: a (#12)");
  commit("migrations/0009_日本 語.sql", "CREATE TABLE z (x);\n", "直接の push");
  commit("migrations/0001_x.sql", "SELECT 2;\n", "feat: 前からあるファイルの書き換え (#13)");
  git("mv", "migrations/0002_moved.sql", "migrations/0011_moved.sql");
  const end = commit("migrations/0010_b.sql", "DROP TABLE a;\n", "feat: c (#14)\n\nRefs #9");
  commit("migrations/0012_later.sql", "DROP TABLE z;\n", "feat: 一覧の末尾より後 (#15)");
  git("checkout", "-q", "main");

  it("足されたマイグレーションを、桁数と名前の変更によらず、先頭の数の順に全部、入れた PR と一緒に拾う", () => {
    assert.deepEqual(
      addedMigrations("v1.0.0", end, repo)?.map((m) => [m.file, m.pull]),
      [
        ["0009_日本 語.sql", undefined],
        ["0010_b.sql", 14],
        ["0011_moved.sql", 14],
        ["20270101000000_new.sql", 12],
      ],
    );
    assert.deepEqual(addedMigrations("v1.0.0", git("rev-parse", "v1.0.0"), repo), []);
    assert.equal(addedMigrations("v9.9.9", end, repo), undefined);
  });

  it("DB の変更の一覧を作れなくても、今ある中身はそのまま出す", async () => {
    for (const [sha, words] of [
      [end, /DB の変更が 4 件あります/u],
      ["f".repeat(40), /DB の変更の一覧を作れませんでした/u],
    ] as const) {
      const { sent, fetcher } = github({
        "/compare/v1.0.0...main": { commits: [{ sha, commit: { message: "feat: a (#2)" } }] },
      });
      await writeReview("o/r", "v1.0.0", "t", { fetcher, cwd: repo });
      const { body } = JSON.parse(sent[0]!.body) as { body: string };
      assert.match(body, words);
      assert.match(body, /\| #2 \|/u);
    }
  });
});

describe("DB の変更の一覧", () => {
  const dataOf = (sql: string) => changesOf(sql).map((c) => c.data);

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
      ["DROP INDEX i", "索引 i を消す"],
      ["DROP VIEW IF EXISTS v", "ビュー v を消す"],
      ["DROP TRIGGER g", "トリガー g を消す"],
      ["INSERT OR IGNORE INTO a VALUES ('DO UPDATE')", "表 a に行を入れる"],
      ["INSERT INTO a (x) VALUES (1) ON CONFLICT (x) DO NOTHING", "表 a に行を入れる"],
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
    ])
      assert.deepEqual(dataOf(sql), ["分からない"], sql);
  });

  it("表の作り直しは、行を写していても、消える側に「作り直す」と出す", () => {
    const sql = `CREATE TABLE a_next (x);
      INSERT INTO a_next SELECT x FROM a;
      DROP TABLE a;
      ALTER TABLE a_next RENAME TO "A";`;
    assert.deepEqual(
      changesOf(sql).filter((c) => c.data === "消える"),
      [{ data: "消える", what: "表 a を作り直す（元の表は消す）" }],
    );
  });

  const row = (file: string, sql: string, number?: number): Migration => ({
    file,
    pull: number,
    changes: changesOf(sql),
  });
  const shownRows = (migrations: readonly Migration[]) =>
    reviewComment([], "o/r", 0, migrations)
      .split("\n")
      .filter((line) => /^\| \S+\.sql \|/u.test(line));

  it("見出しのすぐ後に出し、消える・分からない・消えないを言葉で分け、両方あれば両方を書く", () => {
    const migrations = [
      row("1.sql", "ALTER TABLE a ADD COLUMN b TEXT", 5),
      row("2.sql", "CREATE TABLE c (x); DROP TABLE a"),
      row("3.sql", "PRAGMA x; CREATE TABLE d (x)", 6),
      row("4.sql", "DELETE FROM a; PRAGMA x", 7),
      row("5.sql", "-- 注釈だけ", 8),
    ];
    assert.deepEqual(shownRows(migrations), [
      "| 1.sql | #5 | 消えるデータは無い | 表 a に列 b を足す |",
      "| 2.sql | PR の番号なし | ⚠️ **消える・書き換わる** | 表 a を消す、表 c を作る |",
      "| 3.sql | #6 | ❓ **分からない** | 読み取れない文「PRAGMA x」、表 d を作る |",
      "| 4.sql | #7 | ⚠️ **消える・書き換わる**（ほかに、**分からない**文もある） | 表 a の行を消す、読み取れない文「PRAGMA x」 |",
      "| 5.sql | #8 | ❓ **分からない** | SQL の文が無い |",
    ]);
    const text = reviewComment([], "o/r", 0, migrations);
    assert.ok(text.startsWith(`${MARKER}\n## 配る前に見る変更\n\nDB の変更が 5 件あります`));
    assert.match(text, /書き換わる 2 件、分からない 3 件/u);
    assert.ok(text.indexOf("| 5.sql |") < text.indexOf("マージの前に聞いてほしかった"));
  });

  it("変更が無いときと、一覧を作れなかったときを分けて書く", () => {
    const [none, failed] = [reviewComment([], "o/r", 0, []), reviewComment([], "o/r")];
    assert.match(none, /DB の変更はありません/u);
    assert.doesNotMatch(none, /作れませんでした/u);
    assert.match(failed, /DB の変更の一覧を作れませんでした/u);
    assert.doesNotMatch(failed, /DB の変更はありません/u);
  });

  it("SQL とファイルの名前の書式・HTML・人への知らせを働かせず、1 行に収める", () => {
    const [line, ...others] = shownRows([
      row("1_<b>@x|y.sql", 'DROP TABLE "@someone\n| <img>"; PRAGMA [@x](y)', 1),
    ]);
    assert.deepEqual(others, []);
    assert.doesNotMatch(line!, /@someone|@x|[^\\]<|[^\\]\[/u);
    assert.equal(line!.split(/(?<!\\)\|/u).length, 6);
  });

  it("字数の上限に収まるまで、消えないファイルから縮め、ファイル・PR・消えるかは落とさない", () => {
    const adds = (table: string) =>
      Array.from({ length: 60 }, (_, i) => `ALTER TABLE ${table} ADD COLUMN c${i} TEXT;`).join("");
    const migrations = Array.from({ length: 60 }, (_, i) =>
      row(`${1000 + i}.sql`, `${adds(`t${i}`)}${i === 59 ? "DROP TABLE gone;" : ""}`, 2000 + i),
    );
    const pulls = Array.from({ length: 300 }, (_, i) =>
      pull(5000 + i, `区分: 小さい — ${"あ".repeat(300)}`),
    );
    const text = reviewComment(pulls, "o/r", 0, migrations);
    assert.ok(text.length <= 65_000, `${text.length} 字`);
    for (const { number } of pulls) assert.ok(text.includes(`#${number}（戻せる）`), `#${number}`);
    for (let i = 0; i < 59; i += 1)
      assert.ok(text.includes(`| ${1000 + i}.sql | #${2000 + i} | 消えるデータは無い |`));
    assert.ok(text.includes("| 1059.sql | #2059 | ⚠️ **消える・書き換わる** | 表 gone を消す、"));
    assert.ok(text.includes("（長いので文の数だけ）60 文"));
  });
});

describe("writeReview", () => {
  it("方針の印は、マージした頭の commit に App が付けたチェックだけで決め、読めなければ「不明」にして書き続ける", async () => {
    const own = ROUTINE_PR_AUTHOR.replace("[bot]", "");
    const run = (slug: string, reason?: string, policy?: string) => ({
      name: APPROVAL_CHECK_NAME,
      conclusion: reason === undefined ? "success" : "neutral",
      app: { slug },
      output: approvalOutput({ reason, policy }),
    });
    const other = run("github-actions", undefined, POLICY);
    const cases: [string, unknown, string][] = [
      ["方針で通った", { check_runs: [other, run(own, undefined, POLICY)] }, `方針 ${POLICY}`],
      ["区分が軽くて通った（本文に方針の行）", { check_runs: [other, run(own)] }, ""],
      ["持ち主が Approve した", { check_runs: [run(own, "区分が「守りを弱める」")] }, ""],
      ["読めない（404）", undefined, "方針は不明"],
      ["形の違う答え", { check_runs: [null] }, "方針は不明"],
      ["ほかの App のチェックだけ", { check_runs: [other] }, "方針は不明"],
    ];
    const answers = cases.flatMap(([title, checks], i) => [
      [
        `/pulls/${i + 1}`,
        {
          title,
          body: `区分: 小さい — x\n方針: ${POLICY} の範囲内 — y`,
          head: { sha: `head${i + 1}` },
        },
      ],
      [`/commits/head${i + 1}/check-runs?check_name=${APPROVAL_CHECK_NAME}&filter=latest`, checks],
    ]);
    const { sent, fetcher } = github({
      "/compare/v1.0.0...main": {
        commits: cases.map((_, i) => ({ sha: "x", commit: { message: `a (#${i + 1})` } })),
      },
      "/pulls/2": undefined,
      ...(Object.fromEntries(answers) as Record<string, unknown>),
    });
    await writeReview("o/r", "v1.0.0", "t", { fetcher });
    const { body } = JSON.parse(sent[0]!.body) as { body: string };
    for (const [i, [title, , word]] of cases.entries())
      assert.ok(body.includes(`| #${i + 1} | ${title} | x | 不明 | ${word} | [`), title);
  });

  it("release-please の版の PR に、コメントを 1 つ書く", async () => {
    const { sent, fetcher } = github({});
    await writeReview("o/r", "v1.0.0", "t", { fetcher });
    assert.deepEqual(
      sent.map((s) => [s.method, s.path]),
      [["POST", "/issues/9/comments"]],
    );
    assert.match(sent[0]!.body, /\| #2 \|/u);
  });

  it("自分のコメントがあれば書き直し、ほかの人の同じ印のコメントには触らない", async () => {
    const { sent, fetcher } = github({
      "/issues/9/comments": [
        { id: 70, body: `${MARKER}\n偽`, user: { login: "someone" } },
        { id: 71, body: `${MARKER}\n前`, user: { login: "github-actions[bot]" } },
      ],
    });
    await writeReview("o/r", "v1.0.0", "t", { fetcher });
    assert.deepEqual(
      sent.map((s) => [s.method, s.path]),
      [["PATCH", "/issues/comments/71"]],
    );
  });

  it("100 件を超える commit も、次の頁まで読む。PR の番号が無い commit は数だけ出す", async () => {
    const page = (n: number, message: string) => ({
      commits: Array.from({ length: n }, () => ({ sha: "0123456789", commit: { message } })),
    });
    const { sent, fetcher } = github({
      "/compare/v1.0.0...main?per_page=100&page=1": page(100, "docs: 直接の push"),
      "/compare/v1.0.0...main?per_page=100&page=2": page(1, "feat: a (#2)"),
      "/compare/v1.0.0...main": undefined,
    });
    await writeReview("o/r", "v1.0.0", "t", { fetcher });
    assert.match(sent[0]!.body, /\| #2 \|/u);
    assert.match(sent[0]!.body, /番号が無い commit が 100 件/u);
    assert.match(sent[0]!.body, /0123456 までの一覧/u);
  });

  it("版の PR が無ければ、何も書かない", async () => {
    const { sent, fetcher } = github({ "/pulls?state=open": [] });
    await writeReview("o/r", "v1.0.0", "t", { fetcher });
    assert.deepEqual(sent, []);
  });

  it("リポジトリの名前とタグの値で、送り先の道を変えさせない", async () => {
    const { sent, fetcher } = github({ "/compare/..%2F..%2Fx%3Fy...main": { commits: [] } });
    await writeReview("o/r", "../../x?y", "t", { fetcher });
    assert.equal(sent.length, 1);
    for (const name of ["o/r/../x", "../r", "o/.."]) {
      await assert.rejects(writeReview(name, "v1.0.0", "t", { fetcher }), /owner\/repo の形/u);
    }
  });

  it("読めなければ失敗にする（一部だけの一覧を書かない）", async () => {
    const { sent, fetcher } = github({
      "/compare/v1.0.0...main": {
        commits: [{ sha: "0123456789", commit: { message: "a (#404)" } }],
      },
    });
    await assert.rejects(writeReview("o/r", "v1.0.0", "t", { fetcher }), /HTTP 404/u);
    assert.deepEqual(sent, []);
  });
});
