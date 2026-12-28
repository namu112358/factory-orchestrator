/**
 * 担当者が空の PR を見つける判定（src/github/core/pull-assignee.ts）。ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { it } from "node:test";

import {
  isPullAssigneeRequest,
  pullAssigneeRequestOf,
  pullAssigneeRequests,
  unassignedPull,
} from "../../src/github/core/pull-assignee.ts";

const REPO = { full_name: "owner/repo" };
const pull = (over: Record<string, unknown> = {}) => ({
  number: 7,
  state: "open",
  user: { login: "dev-a" },
  head: { ref: "topic", repo: REPO },
  base: { ref: "main", repo: REPO },
  body: "Closes #1",
  assignees: [],
  ...over,
});
const queueHead = { ref: "mergify/merge-queue/abc", repo: REPO };
const NOT_NEEDED = [
  pull({ assignees: [{ login: "dev-b" }] }),
  pull({ assignees: [null] }),
  pull({ state: "closed" }),
  pull({ user: { login: "mergify[bot]" }, head: queueHead }),
  null,
];

it("unassignedPull は、担当者を選ぶ材料を返す。bot は作った人に数えず、fork ではブランチを返さない", () => {
  const found = { pr: 7, author: "dev-a", head: "topic", body: "Closes #1" };
  assert.deepEqual(unassignedPull(pull()), found);
  assert.deepEqual(unassignedPull(pull({ user: { login: "helper[bot]" }, body: null })), {
    ...found,
    author: null,
    body: "",
  });
  const fork = pull({ head: { ref: "topic", repo: { full_name: "stranger/repo" } } });
  assert.deepEqual(unassignedPull(fork), { ...found, head: null });
  for (const other of NOT_NEEDED) assert.equal(unassignedPull(other), null);
});

it("列のツールの名前のブランチでも、人が作った PR と fork の PR は外さない", () => {
  assert.notEqual(unassignedPull(pull({ head: queueHead })), null);
  const fork = { ...queueHead, repo: { full_name: "stranger/repo" } };
  assert.notEqual(unassignedPull(pull({ user: { login: "mergify[bot]" }, head: fork })), null);
});

it("pullAssigneeRequestOf は、開いた・開き直した PR だけを積む", () => {
  const request = { kind: "pull-assignee", pr: 7 };
  for (const action of ["opened", "reopened"])
    assert.deepEqual(
      pullAssigneeRequestOf("pull_request", { action, pull_request: pull() }),
      request,
    );
  const opened = { action: "opened", pull_request: pull() };
  assert.equal(pullAssigneeRequestOf("issues", opened), null);
  assert.equal(pullAssigneeRequestOf("pull_request", { ...opened, action: "unassigned" }), null);
  for (const other of NOT_NEEDED)
    assert.equal(
      pullAssigneeRequestOf("pull_request", { action: "opened", pull_request: other }),
      null,
    );
});

it("pullAssigneeRequests は、一覧から、担当者が空の PR だけを選ぶ", () => {
  const row = { number: 8, assignees: [], pull_request: {} };
  const rows = [{ number: 9, assignees: [] }, { ...row, assignees: [{ login: "dev-a" }] }, null];
  assert.deepEqual(pullAssigneeRequests([...rows, row]), [{ kind: "pull-assignee", pr: 8 }]);
});

it("isPullAssigneeRequest は、形の合う頼みだけを通す", () => {
  assert.equal(isPullAssigneeRequest({ kind: "pull-assignee", pr: 1 }), true);
  assert.equal(isPullAssigneeRequest({ kind: "pull-assignee", pr: 0 }), false);
});
