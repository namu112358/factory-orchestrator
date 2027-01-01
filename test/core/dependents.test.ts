import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dependentsOf,
  dependentsRequestOf,
  isDependentsRequest,
} from "../../src/github/core/dependents.ts";

const url = (name: string) => `https://api.github.com/repos/${name}`;
const row = (number: unknown, over: object = {}) => ({
  number,
  state: "open",
  repository_url: url("owner/repo"),
  ...over,
});

describe("Issue が閉じた出来事から積む頼み", () => {
  it("閉じた Issue の番号を積む（親の有無に関わらない）", () => {
    const issue = { number: 8, parent_issue_url: null };
    assert.deepEqual(dependentsRequestOf("issues", { action: "closed", issue }), {
      kind: "dependents",
      closed: 8,
    });
  });

  it("閉じた出来事でない・番号が読めないものは積まない", () => {
    const issue = { number: 8 };
    assert.equal(dependentsRequestOf("issues", { action: "reopened", issue }), null);
    assert.equal(dependentsRequestOf("pull_request", { action: "closed", issue }), null);
    assert.equal(dependentsRequestOf("issues", { action: "closed", issue: { number: "8" } }), null);
    assert.equal(dependentsRequestOf("issues", { action: "closed" }), null);
    assert.equal(dependentsRequestOf("issues", null), null);
  });

  it("頼みの形を見分ける", () => {
    assert.equal(isDependentsRequest({ kind: "dependents", closed: 8, repository: "o/r" }), true);
    assert.equal(isDependentsRequest({ kind: "dependents", closed: 0 }), false);
    assert.equal(isDependentsRequest({ kind: "parent-issue", closed: 8 }), false);
  });
});

describe("待っている Issue の一覧", () => {
  it("同じリポジトリの開いている Issue だけを選び、行の数は全部を数える", () => {
    const list = [
      row(21),
      row(22, { state: "closed" }),
      row(23, { repository_url: url("owner/other") }),
      row(24, { repository_url: undefined }),
      row("25"),
      null,
      row(26, { repository_url: url("Owner/Repo") }),
    ];
    assert.deepEqual(dependentsOf(list, "owner/repo"), { count: 7, issues: [21, 26] });
  });

  it("空の一覧と、一覧でない答えを分ける", () => {
    assert.deepEqual(dependentsOf([], "owner/repo"), { count: 0, issues: [] });
    assert.equal(dependentsOf({ message: "x" }, "owner/repo"), null);
    assert.equal(dependentsOf(null, "owner/repo"), null);
  });
});
