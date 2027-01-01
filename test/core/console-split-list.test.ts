import assert from "node:assert/strict";
import { it } from "node:test";

import { listable, type SplitFacts, stageOf } from "../../src/console/core/split-list.ts";
import type { Review } from "../../src/console/core/standing.ts";
import type { SnapshotIssue } from "../../src/flow/core/issue-snapshot.ts";
import type { Phase } from "../../src/flow/core/types.ts";

const MIN = 60_000;
const AT = 1_000 * MIN;
const row = (over: Partial<SplitFacts> = {}): SplitFacts => ({
  issue: 7,
  proposed_at: AT,
  approved_at: null,
  lease_until: 0,
  requested_at: null,
  ...over,
});
const started = row({ approved_at: AT + 1 });

const HELD = ["state:needs-answer"];
/** 案の 1 分後の控え（phase・labels は、その Issue のもの） */
const kept = (phase: Phase | null, labels: string[] = HELD, readAt = AT + MIN) => {
  const issue: SnapshotIssue = {
    issue: 7,
    title: "題",
    people: [],
    labels,
    phase,
    wait: null,
    since: null,
    blockedBy: 0,
    overlapWith: [],
    linkedHold: null,
    autoSkip: null,
    retry: null,
    parent: null,
    children: null,
    blockers: null,
  };
  const snapshot = {
    autoRefine: false,
    issues: [issue],
    stoppedUntil: null,
    accountRests: [],
    limitHits: null,
  };
  return { readAt, snapshot };
};
/** ほかの Issue だけが載った控え */
const closed = (readAt = AT + MIN) => {
  const { snapshot } = kept(null);
  const issues = snapshot.issues.map((i) => ({ ...i, issue: 8 }));
  return { readAt, snapshot: { ...snapshot, issues } };
};
const review = (phase: Phase | null, at = AT + 2 * MIN): Review => ({ phase, wait: null, at });

it("控えも見直しも無ければ出し、答え待ちなら出す", () => {
  assert.equal(listable(row(), null, []), true);
  assert.equal(listable(row(), kept("human-wait"), []), true);
  assert.equal(listable(row(), null, [review("human-wait")]), true);
});

it("控えに無い・見直しで終わった Issue は、作り始めた案でも外す", () => {
  for (const facts of [row(), started]) {
    assert.equal(listable(facts, closed(), []), false);
    assert.equal(listable(facts, kept("human-wait"), [review("done")]), false);
  }
});

it("控えが案より古ければ、控えに無くても、答え待ちでなくても出す", () => {
  assert.equal(listable(row(), closed(AT), []), true);
  assert.equal(listable(row(), kept("refining", [], AT - 1), []), true);
});

it("作り直している案は外し、作り始めた案なら出す", () => {
  for (const phase of ["refine-wait", "refining"] as const) {
    assert.equal(listable(row(), kept(phase), []), false);
    assert.equal(listable(row(), kept("human-wait"), [review(phase)]), false);
    assert.equal(listable(started, kept(phase, []), []), true);
  }
});

it("状態は、案と控えより後の、最後の見直しで決める", () => {
  assert.equal(listable(row(), null, [review("refining", AT)]), true);
  assert.equal(listable(row(), null, [review("refining", AT - 1)]), true);
  assert.equal(listable(row(), kept("human-wait"), [review("refining", AT + MIN)]), true);
  const later = [review("refining"), review("human-wait", AT + 3 * MIN)];
  assert.equal(listable(row(), kept("refining"), later), true);
  // 閉じた後に開き直した Issue
  assert.equal(listable(row(), closed(), [review("human-wait")]), true);
});

it("人が引き取ったか、状態が分からなければ、答え待ちのラベルで決める", () => {
  for (const phase of ["human-driven", null] as const) {
    assert.equal(listable(row(), kept(phase, [...HELD, "next:human"]), []), true);
    assert.equal(listable(row(), kept(phase, ["next:human"]), []), false);
    assert.equal(listable(row(), null, [review(phase)]), true);
  }
});

it("段階は、手を取っているか認めた直後なら作っている途中、作り始めて手が空いていれば途中で止まった", () => {
  const now = AT + 60 * MIN;
  assert.equal(stageOf(row(), now), "waiting");
  assert.equal(stageOf({ ...started, lease_until: now + 1 }, now), "building");
  assert.equal(stageOf({ ...started, lease_until: now }, now), "stopped");
  assert.equal(stageOf(row({ requested_at: now - 5 * MIN + 1 }), now), "building");
  assert.equal(stageOf({ ...started, requested_at: now }, now), "building");
  assert.equal(stageOf(row({ requested_at: now - 5 * MIN }), now), "waiting");
  assert.equal(stageOf(row({ requested_at: now - 6 * MIN }), now), "waiting");
});
