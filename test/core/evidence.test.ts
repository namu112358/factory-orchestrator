/** 証拠が今のコードのものかの判定と、証拠の先頭に出す印。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  changedSince,
  changesOf,
  differing,
  type Evidence,
  evidenceCommits,
  evidencesOf,
  type Freshness,
  markedEvidence,
  pullCommits,
  withoutMark,
} from "../../src/dispatch/core/evidence.ts";
import { evidenceCheckRequestOf } from "../../src/github/core/evidence-check.ts";

const marked = (body: string, freshness: Freshness, name: Evidence["name"] = "evidence") =>
  markedEvidence({ name, body }, freshness);

const A = "a1".repeat(20);
const B = "b2".repeat(20);
const C = "c3".repeat(20);

const file = (filename: string, patch: string | null, extra: Record<string, unknown> = {}) => ({
  filename,
  status: "modified",
  sha: "blob",
  ...(patch === null ? {} : { patch }),
  ...extra,
});
const changes = (...files: unknown[]) => {
  const read = changesOf({ files });
  assert.ok(read);
  return read;
};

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
  const commits = [
    { sha: A, merge: false },
    { sha: B, merge: true },
  ];

  it("証拠に書かれた SHA のうち、PR のいちばん新しい commit。短い SHA も読む", () => {
    assert.deepEqual(evidenceCommits(`<p>${A} と ${B.slice(0, 7)}</p>`, commits).candidates, [B]);
    assert.deepEqual(evidenceCommits(`<p>1234567 と ${A}</p>`, commits).candidates, [A]);
  });

  it("後に足されたのが取り込みの commit だけかを返す", () => {
    assert.equal(evidenceCommits(A, commits).mergedOnly, true);
    assert.equal(evidenceCommits(A, [...commits, { sha: C, merge: false }]).mergedOnly, false);
  });

  it("画像の中身と、前に付けた印の SHA は読まない", () => {
    const none = { candidates: [], mergedOnly: false };
    assert.deepEqual(evidenceCommits(`<img src="data:image/png;base64,x/${A}/y">`, commits), none);
    const withMark = marked("<p>証拠</p>", { kind: "unclear", commit: A });
    assert.match(withMark, new RegExp(A.slice(0, 7), "u"));
    assert.deepEqual(evidenceCommits(withMark, commits), none);
  });

  it("PR に無い SHA だけなら、後ろの 5 つを候補にする", () => {
    const written = Array.from({ length: 7 }, (_, i) => `${i}`.repeat(8));
    assert.deepEqual(evidenceCommits(written.join(" "), commits).candidates, written.slice(-5));
  });

  it("PR に無い 40 字の SHA は、後ろに数字の並びがいくつあっても候補に残し、書かれた順に並べる", () => {
    const digits = Array.from({ length: 6 }, (_, i) => `${i}`.repeat(11));
    const html = [digits[0], C, ...digits.slice(1)].join(" ");
    assert.deepEqual(evidenceCommits(html, commits).candidates, [C, ...digits.slice(-4)]);
    const between = [...digits.slice(0, 5), C, digits[5]].join(" ");
    assert.deepEqual(evidenceCommits(between, commits).candidates, [
      ...digits.slice(2, 5),
      C,
      digits[5],
    ]);
  });

  it("PR に無い 40 字の SHA が 6 つ以上なら、その後ろの 5 つだけを候補にする", () => {
    const full = Array.from({ length: 7 }, (_, i) => `c${i}`.repeat(20));
    const html = [...full, "1234567"].join(" ");
    assert.deepEqual(evidenceCommits(html, commits).candidates, full.slice(-5));
  });

  it("親が 2 つある commit を、取り込みと読む", () => {
    assert.deepEqual(
      pullCommits([{ sha: A, parents: [{}] }, { sha: B, parents: [{}, {}] }, {}]),
      commits,
    );
  });
});

describe("証拠の後に変わったファイル", () => {
  it("文書とテストだけなら、動きは変わっていない", () => {
    const a = file("src/a.ts", "@@ -1 +1 @@\n-1\n+2");
    const quiet = [
      "README.md",
      "docs/a.md",
      "test/a.ts",
      "src/a.test.tsx",
      "pkg/a_test.go",
      "app/test_a.py",
      "src/ATest.java",
    ].map((path) => file(path, "+x"));
    assert.deepEqual(changedSince(changes(a), changes(a, ...quiet), false), []);
  });

  it("テストに名前が似ただけのファイル・依存・設定は、動きを変えるものに数える", () => {
    const paths = ["requirements.txt", "src/contest.ts", "src/latest/a.ts", "wrangler.jsonc"];
    const after = changes(...paths.map((path) => file(path, "+x")));
    assert.deepEqual(changedSince(new Map(), after, false), paths);
  });

  it("行番号だけが変わったファイルは、変わっていない", () => {
    const before = changes(file("src/a.ts", "@@ -1,2 +1,2 @@ f\n 前\n-1\n+2"));
    const after = changes(file("src/a.ts", "@@ -9,2 +9,2 @@ g\n 前\n-1\n+2"));
    assert.deepEqual(changedSince(before, after, false), []);
  });

  it("前後の行だけが変わったら、行を動かしたかもしれないので数える。取り込みだけなら数えない", () => {
    const before = changes(file("src/a.ts", "@@ -1 +1,2 @@\n b()\n+guard()"));
    const after = changes(file("src/a.ts", "@@ -2 +2,2 @@\n c()\n+guard()"));
    assert.deepEqual(changedSince(before, after, false), ["src/a.ts"]);
    assert.deepEqual(changedSince(before, after, true), []);
  });

  it("中身が変わった・変更をやめた・差分の出ないファイルの中身が変わったものを返す", () => {
    const before = changes(
      file("src/a.ts", "+1"),
      file("src/gone.ts", "+1"),
      file("logo.png", null, { sha: "1" }),
    );
    const after = changes(file("src/a.ts", "+2"), file("logo.png", null, { sha: "2" }));
    for (const mergedOnly of [true, false])
      assert.deepEqual(changedSince(before, after, mergedOnly), [
        "logo.png",
        "src/a.ts",
        "src/gone.ts",
      ]);
  });

  it("読めない答えと、ファイルが上限まで来た答えは、比べられない", () => {
    const many = Array.from({ length: 300 }, (_, i) => file(`src/${i}.ts`, "+1"));
    assert.equal(changesOf({ files: many }), null);
    assert.equal(changesOf({}), null);
    assert.equal(changesOf({ files: [{ status: "added" }] }), null);
  });

  it("中身が同じファイルは外す。木を読めなければ外さない", () => {
    const tree = (sha: string) => ({
      truncated: false,
      tree: [
        { path: "lower.ts", sha: "1" },
        { path: "a.ts", sha },
      ],
    });
    const files = ["a.ts", "gone.ts", "lower.ts"];
    assert.deepEqual(differing(files, [tree("1"), tree("2")]), ["a.ts"]);
    assert.deepEqual(differing(files, [tree("1"), { ...tree("1"), truncated: true }]), files);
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
      const html = marked(`${opening}<p>証拠</p>`, stale(["src/a.ts"]));
      assert.ok(html.startsWith(opening + mark), html);
      assert.equal(withoutMark(html), `${opening}<p>証拠</p>`);
    }
  });

  it("付け直しても 1 つだけで、今のコードのものになれば外れる", () => {
    const once = marked("<body>証拠", stale(["src/a.ts"]));
    assert.equal(marked(once, stale(["src/a.ts"])), once);
    assert.equal(marked(once, { kind: "current" }), "<body>証拠");
  });

  it("ファイルの名前は 5 つまで出し、HTML として読ませない", () => {
    const files = ['<img src="x">', "b", "c", "d", "e", "f", "g"];
    const html = marked("<body>", stale(files));
    assert.match(html, /&lt;img src=&quot;x&quot;&gt;/u);
    assert.match(html, /<code>e<\/code> ほか 2 件/u);
    assert.doesNotMatch(html, /<img/u);
  });

  it("commit が分からないときと、比べられないときは、古いとは言わない", () => {
    assert.match(marked("", { kind: "unknown" }), /どの commit のものか分かりません/u);
    assert.match(marked("", { kind: "unclear", commit: A }), /今のコードのものか分かりません/u);
  });
});

describe("解説に出す印", () => {
  it("証拠でなく解説と呼び、確かめたとは言わない", () => {
    const doubts: Freshness[] = [
      { kind: "stale", commit: A, files: ["src/a.ts"] },
      { kind: "unclear", commit: A },
      { kind: "unknown" },
    ];
    for (const doubt of doubts) {
      const html = marked("<body>", doubt, "解説");
      assert.match(html, /この解説[はが]、/u);
      assert.doesNotMatch(html, /証拠|確かめた/u);
    }
  });
});

describe("証拠の一覧", () => {
  it("名前が evidence か 解説 の HTML だけを、置いた人が違うものも含めて返す", () => {
    const row = { number: 1, name: "evidence", type: "embedded_html", body: "x" };
    assert.deepEqual(
      evidencesOf([
        row,
        { ...row, number: 2 },
        { ...row, number: 3, name: "other" },
        { ...row, number: 4, type: "generic" },
        { ...row, number: 5, name: "解説" },
        null,
      ]),
      [
        { number: 1, name: "evidence", body: "x" },
        { number: 2, name: "evidence", body: "x" },
        { number: 5, name: "解説", body: "x" },
      ],
    );
  });
});
