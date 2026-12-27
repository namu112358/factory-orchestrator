/**
 * 着手の札を付けた人を Issue の担当者にする書き込みの差分（src/dispatch/core/assign.ts）。ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type AssignRequest, assignStep, isAssignRequest } from "../../src/dispatch/core/assign.ts";

const request: AssignRequest = { kind: "assign", issue: 7, login: "dev-a", from: ["dev-d"] };
const issue = (assignees: string[], state = "open") => ({
  state,
  assignees: assignees.map((login) => ({ login })),
});

describe("assignStep", () => {
  it("今の担当者との差分だけを書く", () => {
    assert.deepEqual(assignStep(request, issue(["dev-d"])), {
      kind: "go",
      add: true,
      remove: ["dev-d"],
    });
    assert.deepEqual(assignStep(request, issue([])), { kind: "go", add: true, remove: [] });
    assert.deepEqual(assignStep(request, issue(["Dev-A"])), { kind: "unchanged" });
  });

  it("付けた後に外せなかった頼みを受け直したら、外すだけにする", () => {
    assert.deepEqual(assignStep(request, issue(["Dev-D", "dev-a"])), {
      kind: "go",
      add: false,
      remove: ["Dev-D"],
    });
  });

  it("札の後に人が替えた担当者・閉じた Issue・読めない答えでは書かない", () => {
    for (const now of [
      issue(["dev-x"]),
      issue(["dev-d", "dev-x"]),
      issue(["dev-d"], "closed"),
      null,
    ])
      assert.deepEqual(assignStep(request, now), { kind: "stale" });
  });
});

it("isAssignRequest は、形の合う頼みだけを通す", () => {
  assert.equal(isAssignRequest(request), true);
  assert.equal(isAssignRequest({ ...request, from: undefined }), false);
  assert.equal(isAssignRequest({ ...request, kind: "ready" }), false);
});
