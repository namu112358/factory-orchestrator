import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parentReopenRequests } from "../../src/reconcile/core/parent-reopen.ts";

const url = (n: number) => `https://api.github.com/repos/o/r/issues/${n}`;

describe("parentReopenRequests", () => {
  it("親を持つ開いた子から、親ごとに 1 つ頼みを作る（同じ親の子は先に出た子にまとめる）", () => {
    const rows = [
      { number: 30, parent_issue_url: url(10) },
      { number: 31, parent_issue_url: url(10) },
      { number: 32, parent_issue_url: url(11) },
      { number: 33, parent_issue_url: null },
      { number: 34 },
      { number: 35, parent_issue_url: url(12), pull_request: {} },
      { number: null, parent_issue_url: url(13) },
      "壊れた行",
    ];
    assert.deepEqual(parentReopenRequests(rows), [
      { kind: "parent-issue-reopen", child: 30 },
      { kind: "parent-issue-reopen", child: 32 },
    ]);
  });

  it("親を持つ子が無ければ空", () => {
    assert.deepEqual(parentReopenRequests([]), []);
    assert.deepEqual(parentReopenRequests([{ number: 1, parent_issue_url: null }]), []);
  });
});
