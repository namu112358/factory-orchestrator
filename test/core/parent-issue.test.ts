import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CLOSE_COMMENT_WINDOW_MS,
  hasUncheckedItem,
  isParentIssueRequest,
  isParentReopenRequest,
  parentAskComment,
  parentCloseComment,
  parentIssueRequestOf,
  parentReopenComment,
  parentReopenRequestOf,
  parentVerdict,
  reopenCheck,
  reopenCommentsSince,
  reopenVerdict,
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

describe("parentAskComment", () => {
  const cases: [string, number[], string][] = [
    ["1 件なら、その番号だけを書く", [12], "#12"],
    ["2 件以上なら、番号を「・」でつなぐ", [12, 15, 18], "#12・#15・#18"],
  ];
  for (const [name, dropped, numbers] of cases) {
    it(name, () => {
      assert.equal(
        parentAskComment(dropped),
        `子の Issue がすべて閉じましたが、${numbers} は見送りか重複で閉じています。残りの仕事が無ければ、この Issue を閉じてください。あれば、子の Issue を足してください。`,
      );
    });
  }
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

const CLOSED_AT = Date.parse("2026-12-21T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const closedParent = (over: Record<string, unknown> = {}) => ({
  number: 745,
  state: "closed",
  state_reason: "completed",
  closed_at: iso(CLOSED_AT),
  labels: [{ name: "type:feat" }],
  sub_issues_summary: { total: 3, completed: 2 },
  ...over,
});

/** オーケストレーターが閉じる直前に書いたコメント */
const factoryComment = (before = 1000, body = parentCloseComment(744)) => ({
  body,
  created_at: iso(CLOSED_AT - before),
});

describe("reopenVerdict", () => {
  it("自動で completed で閉じ、流れのラベルが無く、開いた子がある親は開け直す", () => {
    assert.deepEqual(reopenVerdict(closedParent(), [factoryComment()]), {
      reopen: true,
      parent: 745,
    });
  });

  const stays: [string, Record<string, unknown>, string][] = [
    ["親が開いている", { state: "open", state_reason: null }, "not-closed"],
    ["not_planned で閉じた", { state_reason: "not_planned" }, "not-completed"],
    ["閉じた理由が無い", { state_reason: null }, "not-completed"],
    ["next:* を持つ", { labels: [{ name: "next:human" }] }, "flow-label"],
    ["state:* を持つ", { labels: [{ name: "state:working" }] }, "flow-label"],
    [
      "子がすべて閉じている",
      { sub_issues_summary: { total: 3, completed: 3 } },
      "no-open-sub-issues",
    ],
    ["子が無い", { sub_issues_summary: { total: 0, completed: 0 } }, "no-open-sub-issues"],
    ["子の数が読めない", { sub_issues_summary: null }, "no-open-sub-issues"],
  ];
  for (const [name, over, reason] of stays) {
    it(`${name}なら開け直さない`, () => {
      assert.deepEqual(reopenVerdict(closedParent(over), [factoryComment()]), {
        reopen: false,
        reason,
      });
    });
  }

  const byHand: [string, unknown][] = [
    ["自動コメントが無い（人が手で閉じた）", []],
    ["コメントの文が違う", [factoryComment(1000, "閉じます")]],
    ["自動コメントが閉じた時刻より後", [factoryComment(-1000)]],
    ["自動コメントが閉じた時刻の 10 分より前", [factoryComment(CLOSE_COMMENT_WINDOW_MS + 1)]],
    ["コメントの時刻が無い", [{ body: parentCloseComment(744) }]],
    ["コメントの一覧が読めない", null],
  ];
  for (const [name, comments] of byHand) {
    it(`${name}なら開け直さない`, () => {
      assert.deepEqual(reopenVerdict(closedParent(), comments), {
        reopen: false,
        reason: "closed-by-hand",
      });
    });
  }

  it("自動コメントがちょうど 10 分前・閉じた時刻と同じなら、自動で閉じたと見る", () => {
    for (const before of [CLOSE_COMMENT_WINDOW_MS, 0]) {
      assert.equal(reopenVerdict(closedParent(), [factoryComment(before)]).reopen, true);
    }
  });

  it("閉じた時刻が無ければ、自動で閉じたと見ない", () => {
    assert.deepEqual(reopenVerdict(closedParent({ closed_at: null }), [factoryComment()]), {
      reopen: false,
      reason: "closed-by-hand",
    });
  });

  it("形の合わない答えでは開け直さない", () => {
    assert.deepEqual(reopenVerdict(null, []), { reopen: false, reason: "bad-shape" });
    assert.deepEqual(reopenVerdict(closedParent({ number: null }), []), {
      reopen: false,
      reason: "bad-shape",
    });
  });
});

describe("reopenCheck・reopenCommentsSince", () => {
  it("コメントを読まずに分かる条件に当たれば、親の番号と閉じた時刻を返す", () => {
    assert.deepEqual(reopenCheck(closedParent()), { ok: true, parent: 745, closedAt: CLOSED_AT });
  });

  it("コメントは閉じた時刻の 10 分前から読む。閉じた時刻が無ければ読まない", () => {
    assert.equal(reopenCommentsSince(CLOSED_AT), iso(CLOSED_AT - CLOSE_COMMENT_WINDOW_MS));
    assert.equal(reopenCommentsSince(null), null);
  });

  it("開け直しのコメントは子の番号を持つ", () => {
    assert.match(parentReopenComment(9), /#9 が開いた/u);
  });
});

describe("parentReopenRequestOf", () => {
  const reopened = (issue: Record<string, unknown>, action = "reopened") => ({
    action,
    issue: { number: 12, ...issue },
  });
  const added = (
    sub: Record<string, unknown>,
    parentIssue?: Record<string, unknown>,
    action = "sub_issue_added",
  ) => ({
    action,
    sub_issue_id: 1,
    sub_issue: { number: 21, state: "open", ...sub },
    parent_issue_id: 2,
    ...(parentIssue === undefined ? {} : { parent_issue: { number: 20, ...parentIssue } }),
  });

  it("issues の reopened で、親を持つ子の番号を持つ頼みにする", () => {
    const request = parentReopenRequestOf(
      "issues",
      reopened({ parent_issue_url: "https://api.github.com/repos/o/r/issues/7" }),
    );
    assert.deepEqual(request, { kind: "parent-issue-reopen", child: 12 });
    assert.equal(isParentReopenRequest(request), true);
  });

  it("issues の reopened で、parent_issue_url が無ければ積み、null なら積まない", () => {
    assert.deepEqual(parentReopenRequestOf("issues", reopened({})), {
      kind: "parent-issue-reopen",
      child: 12,
    });
    assert.equal(parentReopenRequestOf("issues", reopened({ parent_issue_url: null })), null);
  });

  it("sub_issues の sub_issue_added で、開いた子の番号を持つ頼みにする", () => {
    assert.deepEqual(parentReopenRequestOf("sub_issues", added({}, { state: "closed" })), {
      kind: "parent-issue-reopen",
      child: 21,
    });
    assert.deepEqual(parentReopenRequestOf("sub_issues", added({})), {
      kind: "parent-issue-reopen",
      child: 21,
    });
  });

  it("sub_issue_added でも、子が閉じている・親が開いている・子の番号が無いなら積まない", () => {
    assert.equal(parentReopenRequestOf("sub_issues", added({ state: "closed" })), null);
    assert.equal(parentReopenRequestOf("sub_issues", added({}, { state: "open" })), null);
    assert.equal(parentReopenRequestOf("sub_issues", added({ number: null })), null);
  });

  it("ほかの動き・ほかの出来事では積まない", () => {
    for (const action of ["sub_issue_removed", "parent_issue_added", "parent_issue_removed"]) {
      assert.equal(
        parentReopenRequestOf("sub_issues", added({}, { state: "closed" }, action)),
        null,
      );
    }
    assert.equal(parentReopenRequestOf("issues", reopened({}, "closed")), null);
    assert.equal(parentReopenRequestOf("issues", reopened({}, "opened")), null);
    assert.equal(parentReopenRequestOf("issue_comment", reopened({})), null);
    assert.equal(parentReopenRequestOf("issues", added({})), null);
    assert.equal(parentReopenRequestOf("issues", null), null);
  });

  it("閉じる頼みとは見分ける", () => {
    assert.equal(isParentReopenRequest({ kind: "parent-issue", child: 1 }), false);
    assert.equal(isParentIssueRequest({ kind: "parent-issue-reopen", child: 1 }), false);
    assert.equal(isParentReopenRequest({ kind: "parent-issue-reopen", child: 0 }), false);
  });
});
