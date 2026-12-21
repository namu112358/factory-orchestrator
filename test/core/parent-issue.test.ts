import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  hasUncheckedItem,
  isParentIssueRequest,
  parentIssueRequestOf,
  parentVerdict,
} from "../../src/github/core/parent-issue.ts";

const parent = (over: Record<string, unknown> = {}) => ({
  number: 745,
  state: "open",
  body: "## すること\n\n- [x] 配る\n",
  labels: [{ name: "type:feat" }],
  sub_issues_summary: { total: 3, completed: 3, percent_completed: 100 },
  ...over,
});

describe("parentVerdict", () => {
  it("子がすべて閉じ、流れのラベルも未チェックの項目も無い親は閉じる", () => {
    assert.deepEqual(parentVerdict(parent()), { close: true, parent: 745 });
  });

  const keeps: [string, Record<string, unknown>, string][] = [
    ["開いた子が残る", { sub_issues_summary: { total: 3, completed: 2 } }, "open-sub-issues"],
    ["子が無い", { sub_issues_summary: { total: 0, completed: 0 } }, "no-sub-issues"],
    ["子の数が読めない", { sub_issues_summary: null }, "no-sub-issues"],
    ["親が閉じている", { state: "closed" }, "not-open"],
    ["next:* を持つ", { labels: [{ name: "next:human" }] }, "flow-label"],
    ["state:* を持つ", { labels: [{ name: "state:working" }] }, "flow-label"],
    ["本文に - [ ] が残る", { body: "- [ ] 配った後に確かめる" }, "unchecked"],
    ["字下げした * [ ] が残る", { body: "- [x] 親\n  * [ ] 子" }, "unchecked"],
    ["+ [ ] が残る", { body: "+ [ ] 残り" }, "unchecked"],
  ];
  for (const [name, over, reason] of keeps) {
    it(`${name}なら閉じない`, () => {
      assert.deepEqual(parentVerdict(parent(over)), { close: false, reason });
    });
  }

  it("形の合わない答えでは閉じない", () => {
    assert.deepEqual(parentVerdict(null), { close: false, reason: "bad-shape" });
    assert.deepEqual(parentVerdict([parent()]), { close: false, reason: "bad-shape" });
    assert.deepEqual(parentVerdict(parent({ number: null })), {
      close: false,
      reason: "bad-shape",
    });
  });
});

describe("hasUncheckedItem", () => {
  it("コードの囲みの中の - [ ] と、チェック済みの - [x] は数えない", () => {
    const body = ["- [x] 済み", "```markdown", "- [ ] 例", "```", "~~~", "* [ ] 例", "~~~"].join(
      "\n",
    );
    assert.equal(hasUncheckedItem(body), false);
    assert.equal(hasUncheckedItem(parent({ body }).body), false);
    assert.equal(parentVerdict(parent({ body })).close, true);
  });

  it("囲みを閉じた後の - [ ] は数える", () => {
    assert.equal(hasUncheckedItem("```\n- [ ] 例\n```\n- [ ] 残り"), true);
  });

  it("本文が無ければ残りは無い", () => {
    assert.equal(hasUncheckedItem(null), false);
  });

  it("箇条書きでない [ ] は数えない", () => {
    assert.equal(hasUncheckedItem("文の中の - [ ] は項目でない"), false);
  });
});

describe("parentIssueRequestOf", () => {
  const closed = (issue: Record<string, unknown>, action = "closed") => ({
    action,
    issue: { number: 12, ...issue },
  });

  it("issues の closed で、閉じた子の番号を持つ頼みにする", () => {
    const request = parentIssueRequestOf(
      "issues",
      closed({ parent_issue_url: "https://api.github.com/repos/o/r/issues/7" }),
    );
    assert.deepEqual(request, { kind: "parent-issue", child: 12 });
    assert.equal(isParentIssueRequest(request), true);
  });

  it("parent_issue_url が無い（Webhook に載らない）なら積む", () => {
    assert.deepEqual(parentIssueRequestOf("issues", closed({})), {
      kind: "parent-issue",
      child: 12,
    });
  });

  it("parent_issue_url が null（親が無い）なら積まない", () => {
    assert.equal(parentIssueRequestOf("issues", closed({ parent_issue_url: null })), null);
  });

  it("ほかの動き・ほかの出来事では積まない", () => {
    assert.equal(parentIssueRequestOf("issues", closed({}, "opened")), null);
    assert.equal(parentIssueRequestOf("issues", closed({}, "labeled")), null);
    assert.equal(parentIssueRequestOf("issue_comment", closed({})), null);
    assert.equal(parentIssueRequestOf("issues", { action: "closed", issue: {} }), null);
    assert.equal(parentIssueRequestOf("issues", null), null);
  });

  it("形の合わない頼みは見分けない", () => {
    assert.equal(isParentIssueRequest({ kind: "parent-issue", child: 0 }), false);
    assert.equal(isParentIssueRequest({ kind: "parent-issue" }), false);
    assert.equal(isParentIssueRequest({ kind: "main-ci-issue", child: 1 }), false);
  });
});
