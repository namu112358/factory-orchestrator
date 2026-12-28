/** 指摘の記録の読み分け（src/reconcile/core/finding.ts）。D1 への書き込みは test/worker/findings.test.ts */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { annotationOf } from "../../scripts/annotations.ts";
import {
  annotationFindings,
  commentFindings,
  REVIEW_KINDS,
  reviewFindings,
  sonarFindings,
  toolOf,
} from "../../src/reconcile/core/finding.ts";

const REPOSITORY = "owner/repo";
const REVIEWER = "pullfrog[bot]";
const read = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("注釈の題から、検査と規則を読む", () => {
  const cases: [string, string, string | null][] = [
    ["落ちた検査: test-node", "test-node", "failed"],
    ["Fallow: Unused export", "fallow", "Unused-export"],
    ["Fallow: High CRAP score (critical)", "fallow", "High-CRAP-score"],
    ["Fallow: guardrail-weakening", "fallow", "guardrail-weakening"],
    ["Qlty: function-complexity", "qlty", "function-complexity"],
    ["✂️ Knip / Unused exports", "knip", "Unused-exports"],
    [
      "typescript-eslint(no-floating-promises)",
      "oxlint",
      "typescript-eslint(no-floating-promises)",
    ],
    ["node:test", "test", "node:test"],
    ["test/worker/a.test.ts > 組 > 題", "test", "test/worker/a.test.ts"],
    ["core-clock-as-argument", "check", "core-clock-as-argument"],
    // 文章は、中身が混ざりうるので残さない
    ["値 abc が見つかりました", "check", null],
    ["rejects password abc for someone", "check", null],
  ];
  for (const [title, tool, kind] of cases) {
    it(title, () => assert.deepEqual(toolOf(title, "check"), { tool, kind }));
  }

  it("チェックの名前も、文章なら残さない", () => {
    assert.deepEqual(toolOf("some-rule", "配る前の 確かめ"), { tool: "other", kind: "some-rule" });
  });

  it("CI のまとめの題と同じ形を読む", () => {
    const line = /title=(?<title>落ちた検査: )&::/u.exec(read(".github/workflows/ci.yml"));
    assert.equal(line?.groups?.["title"], "落ちた検査: ");
    assert.match(annotationOf({ title: "Qlty: x", message: "" }), /title=Qlty%3A x/u);
  });
});

describe("落ちたチェックの注釈", () => {
  const check = { id: 5, pr: 7, sha: "c1", name: "check", at: 100 };

  it("題のある失敗だけを、文章を残さずに数える", () => {
    const row = {
      path: "src/a.ts",
      annotation_level: "failure",
      title: "Fallow: x",
      message: "秘密",
    };
    const found = annotationFindings(
      [
        row,
        { ...row, annotation_level: "warning" },
        { ...row, title: "" },
        { ...row, path: ".github", title: "落ちた検査: fallow" },
      ],
      check,
      REPOSITORY,
    );
    const common = {
      source: "ci",
      pr: 7,
      sha: "c1",
      tool: "fallow",
      stops: 1,
      answer: null,
      url: "https://github.com/owner/repo/runs/5",
      at: 100,
    };
    assert.deepEqual(found, [
      { ...common, id: "5:0", kind: "x", path: "src/a.ts" },
      { ...common, id: "5:3", kind: "failed", path: null },
    ]);
  });

  it("node:test は、テストのファイルで分ける", () => {
    const row = { path: "test/core/a.test.ts", annotation_level: "failure", title: "node:test" };
    assert.equal(annotationFindings([row], check, REPOSITORY)[0]?.kind, "test/core/a.test.ts");
  });

  it("読めない形なら空", () => {
    assert.deepEqual(annotationFindings({ message: "x" }, check, REPOSITORY), []);
  });
});

describe("行への指摘", () => {
  const comment = {
    id: 1,
    path: "src/a.ts",
    commit_id: "c9",
    original_commit_id: "c2",
    body: '<img alt="P1" src="x"> 抜けています。種類: 判定の抜け',
    user: { login: REVIEWER, type: "Bot" },
    html_url: "https://github.com/owner/repo/pull/7#discussion_r1",
    pull_request_url: "https://api.github.com/repos/owner/repo/pulls/7",
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T01:00:00Z",
  };
  const reply = (body: string, login = "someone") => ({
    ...comment,
    id: 2,
    in_reply_to_id: 1,
    body,
    user: { login, type: "User" },
    updated_at: "2026-12-20T02:00:00Z",
  });

  it("種類・止めるか・PR を読む", () => {
    const { findings, until } = commentFindings([comment], REVIEWER);
    assert.deepEqual(findings, [
      {
        source: "comment",
        id: "1",
        pr: 7,
        tool: "pullfrog",
        kind: "判定の抜け",
        path: "src/a.ts",
        sha: "c2",
        stops: 1,
        answer: null,
        url: comment.html_url,
        at: Date.parse(comment.created_at),
      },
    ]);
    assert.equal(until, Date.parse(comment.updated_at));
  });

  it("一覧に無い種類と、P2 以下の印は、数えない・止めない", () => {
    const body = '<img alt="P2" src="x"> 種類: 気分';
    const [found] = commentFindings([{ ...comment, body }], REVIEWER).findings;
    assert.equal(found?.kind, null);
    assert.equal(found.stops, 0);
  });

  it("囲みや太字を付けた種類も読む", () => {
    for (const body of ["`種類: 好み`", "種類: `好み`", "**種類**: 好み", "**種類:** 好み。"]) {
      assert.equal(
        commentFindings([{ ...comment, body }], REVIEWER).findings[0]?.kind,
        "好み",
        body,
      );
    }
  });

  it("人のコメントは指摘に数えず、返事は答えにする", () => {
    const answers = (body: string, login?: string) =>
      commentFindings([reply(body, login)], REVIEWER);
    assert.deepEqual(answers("直しました（abc）。").findings, []);
    assert.deepEqual(answers("直しました（abc）。").answers, [{ id: "1", answer: "answered" }]);
    assert.deepEqual(answers("誤検知と見ています。").answers, [
      { id: "1", answer: "false-positive" },
    ]);
    assert.deepEqual(answers("誤検知でした、と言いかけて直しました。").answers, [
      { id: "1", answer: "answered" },
    ]);
    // レビュー役の続きの返事は、答えではない
    assert.deepEqual(answers("確かめました。", REVIEWER).answers, []);
  });

  it("何も無ければ、読んだ所を進めない", () => {
    assert.deepEqual(commentFindings([], REVIEWER), { findings: [], answers: [], until: null });
  });
});

describe("止めない指摘", () => {
  const review = { id: 9, pr: 7, sha: "c3", at: 100 };
  const from = { repository: REPOSITORY, reviewer: REVIEWER };
  const sha = "a".repeat(40);

  it("Non-blocking の上の段の項目を、1 つずつ数える", () => {
    const body = [
      "要約",
      "- 要約の項目",
      "### Non-blocking",
      "",
      `- **題。** 文（[\`a.ts#L1\`](https://github.com/owner/repo/blob/${sha}/src/a.ts#L1)）。種類: 好み`,
      "  - 下の段",
      "- 場所も種類も無い",
      "",
      "<!-- PULLFROG_DIVIDER -->",
      "<!--",
      "- Mode: Review",
      "- Files reviewed: 12",
      "-->",
    ].join("\r\n");
    assert.deepEqual(
      reviewFindings({ body }, review, from).map(({ id, sha: seen, kind, path, stops }) => [
        id,
        seen,
        kind,
        path,
        stops,
      ]),
      [
        ["9:0", "c3", "好み", "src/a.ts", 0],
        ["9:1", "c3", null, null, 0],
      ],
    );
  });

  it("節が無ければ空", () => {
    assert.deepEqual(reviewFindings({ body: "- 項目" }, review, from), []);
    assert.deepEqual(reviewFindings([], review, from), []);
  });

  it("種類の一覧は、レビュー役の基準と同じ", () => {
    const [, section = ""] = read(".pullfrog/review.md").split("## 種類を書く");
    const [list = ""] = section.split("\n## ");
    assert.deepEqual(
      [...list.matchAll(/^- (?<kind>[^:\n]+)/gmu)].map((m) => m.groups?.["kind"]),
      REVIEW_KINDS,
    );
  });
});

describe("SonarQube Cloud の指摘", () => {
  const issue = {
    key: "K",
    rule: "typescript:S3358",
    component: "owner_repo:src/a.ts",
    issueStatus: "FIXED",
    creationDate: "2026-12-27T11:26:31+0000",
    message: "残さない",
  };

  it("規則と場所と、その後を読む", () => {
    assert.deepEqual(sonarFindings({ issues: [issue] }, 7, REPOSITORY), [
      {
        source: "sonar",
        id: "K",
        pr: 7,
        tool: "sonarqube",
        kind: "typescript:S3358",
        path: "src/a.ts",
        sha: null,
        stops: 0,
        answer: "fixed",
        url: "https://sonarcloud.io/project/issues?id=owner_repo&pullRequest=7&open=K",
        at: Date.parse(issue.creationDate),
      },
    ]);
  });

  it("開いたままなら答えは無く、読めなければ空", () => {
    const open = { ...issue, issueStatus: "OPEN" };
    assert.equal(sonarFindings({ issues: [open] }, 7, REPOSITORY)[0]?.answer, null);
    assert.deepEqual(sonarFindings(null, 7, REPOSITORY), []);
  });
});
