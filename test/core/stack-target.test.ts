import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stackTarget, unstacked } from "../../src/dispatch/core/stack-target.ts";

const BELOW = { issue: 6, pr: 60, branch: "claude/issue-6" };
const sha = "a".repeat(40);
const pull = (o: Record<string, unknown> = {}) => ({
  state: "open",
  merged: false,
  merged_at: null,
  head: { ref: BELOW.branch, sha },
  ...o,
});
const target = (json: unknown) => stackTarget(BELOW, json, "main");

describe("積む PR の置き方（stackTarget）", () => {
  it("下の PR が開いていれば、下の層へ向けてつなぎ、下の PR の頭と既定のブランチの両方と比べる", () => {
    assert.deepEqual(target(pull()), {
      base: BELOW.branch,
      compareWith: [sha, "main"],
      stackOn: 60,
      unlinkable: false,
      catchUp: false,
    });
  });

  it("マージされていれば、既定のブランチへ向け、つながずに取り込みを頼む。比べる相手は同じ", () => {
    const merged = {
      base: "main",
      compareWith: [sha, "main"],
      stackOn: null,
      unlinkable: false,
      catchUp: true,
    };
    assert.deepEqual(target(pull({ state: "closed", merged: true })), merged);
    const at = { state: "closed", merged: undefined, merged_at: "2027-01-01T00:00:00Z" };
    assert.deepEqual(target(pull(at)), merged);
  });

  it("マージされずに閉じていれば、向き先を替えず、つなげないものとする", () => {
    assert.deepEqual(target(pull({ state: "closed" })), {
      base: BELOW.branch,
      compareWith: [sha, "main"],
      stackOn: null,
      unlinkable: true,
      catchUp: false,
    });
  });

  it("読めない答えは null", () => {
    for (const bad of [null, {}, pull({ state: undefined }), pull({ head: {} })])
      assert.equal(target(bad), null, JSON.stringify(bad));
  });

  it("積む相手が無ければ、既定のブランチへ向け、既定のブランチと比べる", () => {
    assert.deepEqual(unstacked("main"), {
      base: "main",
      compareWith: ["main"],
      stackOn: null,
      unlinkable: false,
      catchUp: false,
    });
  });
});
