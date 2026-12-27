/** 証拠が今のコードのものかの判定と、証拠の先頭に出す印。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  changedSince,
  evidenceCommit,
  evidencesOf,
  markedEvidence,
  withoutMark,
} from "../../src/dispatch/core/evidence.ts";
import { evidenceCheckRequestOf } from "../../src/github/core/evidence-check.ts";

const A = "a1".repeat(20);
const B = "b2".repeat(20);

const file = (filename: string, patch: string | null, extra: Record<string, unknown> = {}) => ({
  filename,
  status: "modified",
  sha: "blob",
  ...(patch === null ? {} : { patch }),
  ...extra,
});
const compared = (...files: unknown[]) => ({ files });

describe("証拠を確かめる頼み", () => {
  const payload = (action: string) => ({ action, pull_request: { number: 12 } });

  it("commit が足されたときと、Ready になったときに積む", () => {
    for (const action of ["synchronize", "ready_for_review"])
      assert.deepEqual(evidenceCheckRequestOf("pull_request", payload(action)), {
        kind: "evidence-check",
        pr: 12,
      });
  });

  it("ほかの出来事と、番号の読めない PR では積まない", () => {
    assert.equal(evidenceCheckRequestOf("pull_request", payload("labeled")), null);
    assert.equal(evidenceCheckRequestOf("pull_request_review", payload("synchronize")), null);
    assert.equal(evidenceCheckRequestOf("pull_request", { action: "synchronize" }), null);
  });
});

describe("証拠の commit", () => {
  it("証拠に書かれた SHA のうち、PR のいちばん新しい commit。短い SHA も読む", () => {
    assert.equal(evidenceCommit(`<p>${A} と ${B.slice(0, 7)}</p>`, [A, B]), B);
    assert.equal(evidenceCommit(`<p>変更後 ${A}</p>`, [A, B]), A);
  });

  it("画像の中身と、前に付けた印の SHA は読まない", () => {
    assert.equal(evidenceCommit(`<img src="data:image/png;base64,x/${A}/y">`, [A]), null);
    const marked = markedEvidence("<p>証拠</p>", { kind: "unclear", commit: A });
    assert.match(marked, new RegExp(A.slice(0, 7), "u"));
    assert.equal(evidenceCommit(marked, [A]), null);
  });

  it("PR に無い SHA だけなら、分からない", () => {
    assert.equal(evidenceCommit("<p>1234567</p>", [A]), null);
  });
});

describe("証拠の後に変わったファイル", () => {
  it("文書とテストだけなら、動きは変わっていない", () => {
    const before = compared(file("src/a.ts", "@@ -1 +1 @@\n-1\n+2"));
    const after = compared(
      file("src/a.ts", "@@ -1 +1 @@\n-1\n+2"),
      ...[
        "README.md",
        "docs/a.md",
        "test/a.ts",
        "src/a.test.tsx",
        "pkg/a_test.go",
        "app/test_a.py",
        "src/ATest.java",
      ].map((path) => file(path, "+x")),
    );
    assert.deepEqual(changedSince(before, after), []);
  });

  it("テストに名前が似ただけのファイル・依存・設定は、動きを変えるものに数える", () => {
    const paths = ["requirements.txt", "src/contest.ts", "src/latest/a.ts", "wrangler.jsonc"];
    assert.deepEqual(
      changedSince(compared(), compared(...paths.map((path) => file(path, "+x")))),
      paths,
    );
  });

  it("土台の取り込みで行番号と前後の行だけが変わったファイルは、変わっていない", () => {
    assert.deepEqual(
      changedSince(
        compared(file("src/a.ts", "@@ -1,2 +1,2 @@\n 前\n-1\n+2")),
        compared(file("src/a.ts", "@@ -9,2 +9,2 @@\n 別の行\n-1\n+2")),
      ),
      [],
    );
  });

  it("中身が変わった・変更をやめた・差分の出ないファイルの中身が変わったものを返す", () => {
    assert.deepEqual(
      changedSince(
        compared(
          file("src/a.ts", "+1"),
          file("src/gone.ts", "+1"),
          file("logo.png", null, { sha: "1" }),
        ),
        compared(file("src/a.ts", "+2"), file("logo.png", null, { sha: "2" })),
      ),
      ["logo.png", "src/a.ts", "src/gone.ts"],
    );
  });

  it("読めない答えと、ファイルが上限まで来た答えは、比べられない", () => {
    const many = compared(...Array.from({ length: 300 }, (_, i) => file(`src/${i}.ts`, "+1")));
    assert.equal(changedSince(compared(), many), null);
    assert.equal(changedSince(compared(), {}), null);
    assert.equal(changedSince(compared({ status: "added" }), compared()), null);
  });
});

describe("証拠に出す印", () => {
  const stale = (files: string[]) => ({ kind: "stale", commit: A, files }) as const;

  it("本文の始まりに入れる。body が無い証拠でも、DOCTYPE より前には置かない", () => {
    const mark = "<!-- factory:evidence-mark -->";
    for (const opening of [
      '<!doctype html><html><head></head><body class="x">',
      "<!doctype html><html><head><title>証拠</title></head>",
      '<!doctype html><html lang="ja">',
      "<!doctype html>",
      "",
    ]) {
      const html = markedEvidence(`${opening}<p>証拠</p>`, stale(["src/a.ts"]));
      assert.ok(html.startsWith(opening + mark), html);
      assert.equal(withoutMark(html), `${opening}<p>証拠</p>`);
    }
  });

  it("付け直しても 1 つだけで、今のコードのものになれば外れる", () => {
    const once = markedEvidence("<body>証拠", stale(["src/a.ts"]));
    assert.equal(markedEvidence(once, stale(["src/a.ts"])), once);
    assert.equal(markedEvidence(once, { kind: "current" }), "<body>証拠");
  });

  it("ファイルの名前は 5 つまで出し、HTML として読ませない", () => {
    const files = ['<img src="x">', "b", "c", "d", "e", "f", "g"];
    const html = markedEvidence("<body>", stale(files));
    assert.match(html, /&lt;img src=&quot;x&quot;&gt;/u);
    assert.match(html, /<code>e<\/code> ほか 2 件/u);
    assert.doesNotMatch(html, /<img/u);
  });

  it("commit が分からないときと、比べられないときは、古いとは言わない", () => {
    assert.match(markedEvidence("", { kind: "unknown" }), /どの commit のものか分かりません/u);
    assert.match(
      markedEvidence("", { kind: "unclear", commit: A }),
      /今のコードのものか分かりません/u,
    );
  });
});

describe("証拠の一覧", () => {
  it("名前が evidence の HTML だけを、置いた人が違うものも含めて返す", () => {
    const row = { number: 1, name: "evidence", type: "embedded_html", body: "x" };
    assert.deepEqual(
      evidencesOf([
        row,
        { ...row, number: 2 },
        { ...row, number: 3, name: "other" },
        { ...row, number: 4, type: "generic" },
        null,
      ]),
      [
        { number: 1, body: "x" },
        { number: 2, body: "x" },
      ],
    );
  });
});
