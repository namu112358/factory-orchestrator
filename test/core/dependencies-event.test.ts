import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isUnblockedRequest,
  unblockedRequestOf,
} from "../../src/github/core/dependencies-event.ts";

const OWN = { id: 42, full_name: "Owner/Repo" };
const NAMED = "https://api.github.com/repos/owner/repo";

const removed = (blocked: object = {}, over: object = {}) => ({
  action: "blocked_by_removed",
  blocked_issue: { number: 21, state: "open", repository_url: NAMED, ...blocked },
  blocking_issue: { number: 8, state: "open", repository_url: NAMED },
  blocking_issue_repo: OWN,
  repository: OWN,
  ...over,
});

const of = (payload: unknown, event = "issue_dependencies") => unblockedRequestOf(event, payload);

describe("前提を外した出来事から積む頼み", () => {
  it("待っていた側の Issue の番号を積む", () => {
    assert.deepEqual(of(removed()), { kind: "unblocked", issue: 21 });
  });

  it("前提が別のリポジトリの Issue でも、待っていた側がこのリポジトリなら積む", () => {
    const other = { id: 7, full_name: "owner/other" };
    assert.deepEqual(of(removed({}, { blocking_issue_repo: other })), {
      kind: "unblocked",
      issue: 21,
    });
  });

  it("repository_url が ID の形でも、このリポジトリのものなら積む", () => {
    const url = (id: number) => `https://api.github.com/repositories/${id}`;
    assert.deepEqual(of(removed({ repository_url: url(42) })), { kind: "unblocked", issue: 21 });
    assert.equal(of(removed({ repository_url: url(142) })), null);
  });

  it("待っていた側が別のリポジトリか、どのリポジトリのものか分からなければ積まない", () => {
    for (const repository_url of [
      "https://api.github.com/repos/owner/other",
      "https://api.github.com/repos/other/repo",
      "https://api.github.com/repos/owner/repo-2",
      null,
      undefined,
    ]) {
      assert.equal(of(removed({ repository_url })), null, String(repository_url));
    }
    assert.equal(of(removed({}, { repository: null })), null);
    assert.equal(
      of(
        removed({ repository_url: "https://api.github.com/repositories/null" }, { repository: {} }),
      ),
      null,
    );
  });

  it("足した・前提だった側に届いた・閉じた Issue・番号の無い出来事では積まない", () => {
    for (const action of ["blocked_by_added", "blocking_added", "blocking_removed", undefined]) {
      assert.equal(of(removed({}, { action })), null, String(action));
    }
    assert.equal(of(removed({ state: "closed" })), null);
    assert.equal(of(removed({ number: null })), null);
    assert.equal(of(removed({}, { blocked_issue: null })), null);
    assert.equal(of(null), null);
  });

  it("ほかの出来事では積まない", () => {
    assert.equal(of(removed(), "issues"), null);
  });

  it("キューから届いた頼みを見分ける", () => {
    assert.equal(isUnblockedRequest({ kind: "unblocked", issue: 21, repository: "o/r" }), true);
    assert.equal(isUnblockedRequest({ kind: "unblocked", issue: 0 }), false);
    assert.equal(isUnblockedRequest({ kind: "parent-issue", issue: 21 }), false);
  });
});
