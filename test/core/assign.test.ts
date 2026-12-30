/**
 * 実装の札を付けた人を Issue の担当者にする書き込みの差分（src/dispatch/core/assign.ts）。ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type AssignRequest,
  assignStep,
  handedOver,
  handoffUntil,
  isAssignRequest,
} from "../../src/dispatch/core/assign.ts";
import { EMPTY_OWNER } from "../../src/flow/core/person.ts";

const request: AssignRequest = { kind: "assign", issue: 7, login: "dev-a" };
const placed = (...logins: string[]) => logins.map((login) => ({ login, at: 1 }));
const issue = (assignees: string[], state = "open") => ({
  state,
  assignees: assignees.map((login) => ({ login })),
});

describe("assignStep", () => {
  it("今の担当者との差分だけを書く", () => {
    assert.deepEqual(assignStep(request, issue(["dev-d"]), placed("dev-d")), {
      kind: "go",
      add: true,
      remove: ["dev-d"],
    });
    assert.deepEqual(assignStep(request, issue([]), []), { kind: "go", add: true, remove: [] });
    assert.deepEqual(assignStep(request, issue(["Dev-A"]), placed("dev-a")), { kind: "unchanged" });
  });

  it("付けた後に外せなかった頼みを受け直したら、外すだけにする", () => {
    assert.deepEqual(assignStep(request, issue(["Dev-D", "dev-a"]), placed("dev-d", "dev-a")), {
      kind: "go",
      add: false,
      remove: ["Dev-D"],
    });
  });

  it("人が明示的に入れた担当者・bot だけの担当者・閉じた Issue・読めない答えでは書かない", () => {
    for (const now of [
      issue(["dev-x"]),
      issue(["dev-d", "dev-x"]),
      issue(["helper[bot]"]),
      issue(["dev-d"], "closed"),
      null,
    ])
      assert.deepEqual(assignStep(request, now, placed("dev-d")), { kind: "stale" });
  });

  it("仕組みの入れた人と並ぶ bot は外さない", () => {
    assert.deepEqual(assignStep(request, issue(["helper[bot]", "dev-d"]), placed("dev-d")), {
      kind: "go",
      add: true,
      remove: ["dev-d"],
    });
  });
});

describe("付け替えの書き込みを待つ", () => {
  const T0 = Date.parse("2026-10-01T00:00:00.400Z");
  const FIVE_MIN = 5 * 60_000;
  const handoff = { login: "dev-a", at: T0 };
  const before = { ...EMPTY_OWNER, assignee: "dev-d", markedBy: "dev-a", seenAt: T0 - 1000 };

  it("前の担当者が持ち主の間だけ、頼んでから 5 分まで待つ", () => {
    assert.equal(handoffUntil(before, handoff, T0), T0 + FIVE_MIN);
    assert.equal(handoffUntil(before, handoff, T0 + FIVE_MIN), null);
    assert.equal(handoffUntil(before, null, T0), null);
    assert.equal(handoffUntil({ ...before, assignee: "Dev-A" }, handoff, T0), null);
    assert.equal(handoffUntil({ ...before, assignee: null }, handoff, T0), null);
  });

  it("書き終えたら担当者を替える。書いた後の出来事を読んでいれば、そのままにする", () => {
    const written = { ...before, placed: placed("dev-d").concat({ login: "dev-a", at: T0 }) };
    assert.deepEqual(handedOver(written, "dev-a"), {
      ...written,
      assignee: "dev-a",
      seenAt: T0 - 400,
    });
    const newer = { ...written, assignee: "dev-x", seenAt: T0 + 600 };
    assert.deepEqual(handedOver(newer, "dev-a"), newer);
    assert.deepEqual(handedOver(before, "dev-a"), before);
  });
});

it("isAssignRequest は、形の合う頼みだけを通す", () => {
  assert.equal(isAssignRequest(request), true);
  assert.equal(isAssignRequest({ ...request, from: ["dev-d"] }), true, "前の版の頼み");
  assert.equal(isAssignRequest({ ...request, login: undefined }), false);
  assert.equal(isAssignRequest({ ...request, kind: "ready" }), false);
});
