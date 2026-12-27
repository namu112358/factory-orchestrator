import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { outcomesOf } from "../../src/ingest/core/outcomes.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";

const REPO = "owner/repo";
const SHA = "15abe61776fb7651148cdd48a2d766b6a0902377";
const AT = "2026-12-22T06:00:00Z";

const pull = (body: unknown, more: object = {}, action = "closed") => ({
  action,
  repository: { full_name: REPO },
  pull_request: {
    number: 20,
    body,
    merged: true,
    created_at: AT,
    head: { ref: "revert-10", repo: { full_name: REPO } },
    base: { ref: "main", repo: { full_name: REPO } },
    ...more,
  },
});

const issue = (body: unknown, more: object = {}, action = "closed") => ({
  action,
  repository: { full_name: REPO },
  issue: {
    number: 30,
    body,
    created_at: AT,
    state_reason: "completed",
    author_association: "OWNER",
    ...more,
  },
});

const ofPull = (...args: Parameters<typeof pull>) =>
  outcomesOf("pull_request", pull(...args), DEFAULT_NAMING);
const ofIssue = (...args: Parameters<typeof issue>) =>
  outcomesOf("issues", issue(...args), DEFAULT_NAMING);

describe("マージした PR のその後を、本文の参照から読む", () => {
  it("戻す PR の 3 つの形と、原因の行を読む", () => {
    const body = [
      "Reverts Owner/Repo#10",
      "Reverts #11",
      `This reverts commit ${SHA}, reversing`,
      "原因: #12",
      "原因：#13",
    ].join("\r\n");
    assert.deepEqual(ofPull(body), {
      source: { kind: "pull", number: 20 },
      at: Date.parse(AT),
      targets: [
        { kind: "reverted", pr: 10 },
        { kind: "reverted", pr: 11 },
        { kind: "reverted", sha: SHA },
        { kind: "caused-fix", pr: 12 },
        { kind: "caused-fix", pr: 13 },
      ],
    });
  });

  it("別のリポジトリ・文の途中・引用・コードの囲み・隠しコメントの参照は読まない", () => {
    const bodies = [
      "Reverts other/repo#10",
      "この PR の原因: #10",
      "原因: #10 かもしれない",
      "> 原因: #10",
      "`原因: #10`",
      "原因: `x`#10",
      "1. ```\n   原因: #10\n   ```",
      "```\n    ```\n原因: #10\n```",
      "```text\n原因: #10\n```",
      "````\n```\n原因: #10\n```\n````",
      "~~~\n原因: #10",
      "<!-- 例:\n原因: #10\n-->",
      "<!-- 閉じ忘れ\n原因: #10",
      "",
      null,
    ];
    for (const body of bodies) assert.equal(ofPull(body), null, String(body));
  });

  it("コードの囲み・文中のコードの後の行は読む", () => {
    for (const code of [
      "```\nx\n```",
      "```x```",
      "- ```sh\n  x\n  ```",
      "印は `<!-- 例:` で始める",
    ]) {
      assert.deepEqual(ofPull(`${code}\n原因: #10`)?.targets, [{ kind: "caused-fix", pr: 10 }]);
    }
  });

  it("マージされずに閉じた・土台でないブランチに入った・fork の PR と、閉じる前の PR は読まない", () => {
    const body = "Reverts #10";
    assert.equal(ofPull(body, { merged: false }), null);
    assert.equal(ofPull(body, { base: { ref: "stack", repo: { full_name: REPO } } }), null);
    assert.equal(ofPull(body, { head: { ref: "x", repo: { full_name: "fork/repo" } } }), null);
    assert.equal(ofPull(body, {}, "edited"), null);
  });

  it("Issue は、書き込みの権限のある人が書いて、済んで閉じたものの原因だけを読む", () => {
    const body = "原因: #10\nReverts #11";
    assert.deepEqual(ofIssue(body), {
      source: { kind: "issue", number: 30 },
      at: Date.parse(AT),
      targets: [{ kind: "caused-fix", pr: 10 }],
    });
    assert.equal(ofIssue(body, { state_reason: "not_planned" }), null);
    assert.equal(ofIssue(body, { author_association: "NONE" }), null);
    assert.equal(ofIssue(body, {}, "opened"), null);
  });

  it("PR と Issue のほかの出来事は読まない", () => {
    const payload = { ...pull("原因: #10"), ...issue("原因: #10") };
    assert.equal(outcomesOf("discussion", payload, DEFAULT_NAMING), null);
  });
});
