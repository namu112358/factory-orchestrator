/**
 * 一覧の行から読む親子と前提の数（src/reconcile/core/issue-links.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { issueLinks } from "../../src/reconcile/core/issue-links.ts";

const linksOf = (row: object) => issueLinks([{ number: 1, ...row }], "Acme/App")[0];
const parentIn = (path: string) =>
  linksOf({ parent_issue_url: `https://api.github.com/repos/${path}` })?.parent;

describe("issueLinks", () => {
  it("同じリポジトリの親だけを結び、リポジトリの名前の大文字と小文字は区別しない", () => {
    assert.equal(parentIn("Acme/App/issues/2105"), 2105);
    assert.equal(parentIn("acme/app/issues/10"), 10);
    assert.equal(parentIn("acme/other/issues/10"), null);
    assert.equal(parentIn("other/app/issues/10"), null);
    assert.equal(parentIn("acme/app/pulls/10"), null);
    assert.equal(parentIn("acme/app/issues/10/events"), null);
    assert.equal(linksOf({ parent_issue_url: null })?.parent, null);
  });

  it("子の数を読み、片方でも読めなければ、分からないとする", () => {
    const childrenIn = (sub_issues_summary: unknown) => linksOf({ sub_issues_summary })?.children;
    assert.deepEqual(childrenIn({ total: 3, completed: 1, percent_completed: 33 }), {
      total: 3,
      completed: 1,
    });
    assert.deepEqual(childrenIn({ total: 0, completed: 0 }), { total: 0, completed: 0 });
    assert.equal(childrenIn({ total: 3 }), null);
    assert.equal(childrenIn({ completed: 1 }), null);
    assert.equal(childrenIn(undefined), null);
  });

  it("開いている前提の数を読み、1 件以上なら番号は分からないままにする。欄が無ければ、待ちが無いとはしない", () => {
    const blockersIn = (summary: unknown) =>
      linksOf({ issue_dependencies_summary: summary })?.blockers;
    assert.deepEqual(blockersIn({ blocked_by: 2, total_blocked_by: 5 }), {
      count: 2,
      issues: null,
    });
    assert.deepEqual(blockersIn({ blocked_by: 0, total_blocked_by: 5 }), { count: 0, issues: [] });
    assert.equal(blockersIn(undefined), null);
  });

  it("PR と、形の合わない行は読まない", () => {
    assert.deepEqual(
      issueLinks([{ number: 1, pull_request: {} }, { number: "1" }, "x"], "a/b"),
      [],
    );
  });
});
