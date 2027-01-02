/**
 * 開いているのに担当者が空の Issue を見つける判定（src/github/core/working-assignee.ts）。ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assigneeCandidates,
  isWorkingAssigneeRequest,
  lastMarker,
  keepersOf,
  needsAssignee,
  noAssigneeComment,
  unassignedWait,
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

const NOT_NEEDED = [
  issue({ assignees: [{ login: "dev-a" }] }),
  issue({ assignees: [{ login: "helper[bot]" }] }),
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

  const request = { kind: "working-assignee", issue: 7 };

  it("開いた・開き直したときは、どのラベルでも、無くても積む", () => {
    for (const action of ["opened", "reopened"])
      for (const labels of [[], [{ name: "next:human" }], [{ name: "type:epic" }]])
        assert.deepEqual(
          workingAssigneeRequestOf(
            "issues",
            event({ action, label: undefined, issue: issue({ labels }) }),
          ),
          request,
        );
  });

  it("着手の合図か作業中のラベルが付いたときに積む", () => {
    for (const name of ["next:implement", "next:refine", "next:research", "state:working"])
      assert.deepEqual(workingAssigneeRequestOf("issues", event({ label: { name } })), request);
  });

  it("ほかのラベル・担当者を外した出来事・担当者のいる Issue・ほかの種類の出来事では積まない", () => {
    assert.equal(workingAssigneeRequestOf("issues", event({ label: { name: "bug" } })), null);
    assert.equal(
      workingAssigneeRequestOf("issues", event({ label: { name: "next:human" } })),
      null,
    );
    assert.equal(workingAssigneeRequestOf("issues", event({ action: "unassigned" })), null);
    assert.equal(workingAssigneeRequestOf("issue_comment", event()), null);
    assert.equal(workingAssigneeRequestOf("issues", null), null);
    for (const other of NOT_NEEDED)
      assert.equal(workingAssigneeRequestOf("issues", event({ issue: other })), null);
  });
});

it("workingAssigneeRequests は、一覧から、担当者が空の Issue だけを、ラベルに関わらず選ぶ", () => {
  const rows = [
    ...NOT_NEEDED,
    null,
    issue({ number: 8 }),
    issue({ number: 9, labels: [{ name: "next:human" }] }),
    issue({ number: 10, labels: [] }),
  ];
  assert.deepEqual(
    workingAssigneeRequests(rows),
    [8, 9, 10].map((n) => ({ kind: "working-assignee", issue: n })),
  );
});

it("needsAssignee は、担当者の要る Issue の作った人と、付いている印を返す。bot は人に数えない", () => {
  assert.deepEqual(needsAssignee(issue()), {
    author: "dev-z",
    splitChild: false,
    working: true,
    human: false,
  });
  assert.deepEqual(
    needsAssignee(issue({ user: { login: "helper[bot]" }, labels: [{ name: "next:human" }] })),
    { author: null, splitChild: false, working: false, human: true },
  );
  for (const other of [...NOT_NEEDED, null]) assert.equal(needsAssignee(other), null);
});

it("keepersOf は、人の担当者を先に、作った人を後に返す", () => {
  const assignees = [{ login: "helper[bot]" }, { login: "dev-a" }];
  assert.deepEqual(keepersOf(issue({ assignees })), [null, "dev-a", "dev-z"]);
  assert.deepEqual(keepersOf(null), []);
});

it("assigneeCandidates は、順を保ち、同じ人を 1 回だけにする", () => {
  assert.deepEqual(assigneeCandidates([null, "dev-b", "Dev-A", "dev-a", null]), ["dev-b", "Dev-A"]);
});

it("isWorkingAssigneeRequest は、形の合う頼みだけを通す", () => {
  assert.equal(isWorkingAssigneeRequest({ kind: "working-assignee", issue: 1 }), true);
  assert.equal(isWorkingAssigneeRequest({ kind: "working-assignee", issue: 0 }), false);
});

it("lastMarker は、実装の札を最後に付けた人を返す。bot の付けた札と、ほかのラベルは飛ばす", () => {
  const labeled = (login: string, name = "next:implement", event = "labeled") => ({
    event,
    label: { name },
    actor: { login },
  });
  const rows = [
    labeled("dev-a"),
    labeled("dev-b"),
    labeled("dev-c", "state:working"),
    labeled("dev-d", "next:refine"),
    labeled("dev-e", "next:implement", "unlabeled"),
    null,
  ];
  assert.equal(lastMarker(rows), "dev-b");
  assert.equal(lastMarker([...rows, labeled("helper[bot]")]), "dev-b");
  assert.equal(lastMarker([labeled("helper[bot]")]), null);
  assert.equal(lastMarker([]), null);
});

it("unassignedWait は、最後に外されてから 5 分までの残りを返す", () => {
  const now = Date.parse("2026-12-30T12:00:00Z");
  const ago = (ms: number, event = "unassigned") => ({
    event,
    created_at: new Date(now - ms).toISOString(),
  });
  assert.equal(unassignedWait([ago(3_600_000), ago(60_000)], now), 240_000);
  assert.equal(unassignedWait([ago(300_000)], now), 0);
  assert.equal(unassignedWait([ago(299_000)], now), 1000);
  assert.equal(unassignedWait([ago(-60_000)], now), 300_000);
  assert.equal(unassignedWait([ago(1000, "assigned"), { event: "unassigned" }, null], now), 0);
  assert.equal(unassignedWait([], now), 0);
});

it("noAssigneeComment は、作業中を外したときだけ、そのことを書く", () => {
  assert.match(noAssigneeComment(true), /state:working/u);
  assert.doesNotMatch(noAssigneeComment(false), /state:working/u);
  for (const working of [true, false]) assert.match(noAssigneeComment(working), /next:human/u);
});
