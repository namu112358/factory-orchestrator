/**
 * 作業中なのに担当者が空の Issue を見つける判定（src/github/core/working-assignee.ts）。ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assigneeCandidates,
  isWorkingAssigneeRequest,
  lastWorker,
  needsAssignee,
  workingAssigneeRequestOf,
  workingAssigneeRequests,
} from "../../src/github/core/working-assignee.ts";

const issue = (over: Record<string, unknown> = {}) => ({
  number: 7,
  state: "open",
  labels: [{ name: "state:working" }],
  assignees: [],
  user: { login: "dev-z" },
  ...over,
});

const NOT_EMPTY_WORKING = [
  issue({ assignees: [{ login: "dev-a" }] }),
  issue({ assignees: [{ login: "helper[bot]" }] }),
  issue({ labels: [{ name: "next:implement" }] }),
  issue({ state: "closed" }),
  issue({ pull_request: {} }),
];

describe("workingAssigneeRequestOf", () => {
  const event = (over: Record<string, unknown> = {}) => ({
    action: "labeled",
    label: { name: "state:working" },
    issue: issue(),
    ...over,
  });

  it("作業中のラベルが付いたときと、付けて開いたときに積む", () => {
    const request = { kind: "working-assignee", issue: 7 };
    assert.deepEqual(workingAssigneeRequestOf("issues", event()), request);
    assert.deepEqual(
      workingAssigneeRequestOf("issues", event({ action: "opened", label: undefined })),
      request,
    );
  });

  it("ほかのラベル・担当者を外した出来事・担当者のいる Issue・ほかの種類の出来事では積まない", () => {
    assert.equal(workingAssigneeRequestOf("issues", event({ label: { name: "bug" } })), null);
    assert.equal(workingAssigneeRequestOf("issues", event({ action: "unassigned" })), null);
    assert.equal(workingAssigneeRequestOf("issue_comment", event()), null);
    assert.equal(workingAssigneeRequestOf("issues", null), null);
    for (const other of NOT_EMPTY_WORKING)
      assert.equal(workingAssigneeRequestOf("issues", event({ issue: other })), null);
  });
});

it("workingAssigneeRequests は、一覧から、作業中で担当者が空の Issue だけを選ぶ", () => {
  assert.deepEqual(workingAssigneeRequests([...NOT_EMPTY_WORKING, null, issue({ number: 8 })]), [
    { kind: "working-assignee", issue: 8 },
  ]);
});

it("needsAssignee は、担当者の要る Issue の作った人を返す。bot は人に数えない", () => {
  assert.deepEqual(needsAssignee(issue()), { author: "dev-z" });
  assert.deepEqual(needsAssignee(issue({ user: { login: "helper[bot]" } })), { author: null });
  for (const other of [...NOT_EMPTY_WORKING, null]) assert.equal(needsAssignee(other), null);
});

it("assigneeCandidates は、順を保ち、同じ人を 1 回だけにする", () => {
  assert.deepEqual(assigneeCandidates([null, "dev-b", "Dev-A", "dev-a", null]), ["dev-b", "Dev-A"]);
});

it("isWorkingAssigneeRequest は、形の合う頼みだけを通す", () => {
  assert.equal(isWorkingAssigneeRequest({ kind: "working-assignee", issue: 1 }), true);
  assert.equal(isWorkingAssigneeRequest({ kind: "working-assignee", issue: 0 }), false);
});

it("lastWorker は、作業中のラベルか着手の札を最後に付けた人を返す。最後が bot なら、前の人に戻らない", () => {
  const labeled = (login: string, name = "state:working", event = "labeled") => ({
    event,
    label: { name },
    actor: { login },
  });
  const rows = [labeled("dev-a"), labeled("dev-b"), labeled("dev-c", "bug")];
  assert.equal(
    lastWorker([...rows, labeled("dev-d", "state:working", "unlabeled"), null]),
    "dev-b",
  );
  assert.equal(lastWorker([...rows, labeled("helper[bot]")]), null);
  assert.equal(lastWorker([...rows, labeled("dev-e", "next:implement")]), "dev-e");
  assert.equal(lastWorker([]), null);
});
