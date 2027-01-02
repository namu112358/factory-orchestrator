/**
 * 分けた PR の残りを続けるときの決め方（src/director/core/plan.ts の resume）と、Issue に書く文。
 * 続けてよいかの判定は continue.test.ts、台帳と起動までは test/worker/auto-continue.test.ts
 */
import assert from "node:assert/strict";
import { it } from "node:test";

import { continuedNote, heldBackNote } from "../../src/director/core/continue-note.ts";
import { applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import { gateState, plan, type Ledger, type RunRow } from "../../src/director/core/plan.ts";
import type { Resume } from "../../src/director/core/resume.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";

const NOW = Date.UTC(2027, 0, 1);
const none = { state: "none", completedAt: null } as const;
const pull: ObservedPull = {
  number: 20,
  state: "merged",
  draft: false,
  headSha: "a1",
  closedAt: NOW,
  ci: none,
  review: none,
  changesRequestedAt: null,
  conflict: false,
  reopenedAt: null,
  conflictPending: false,
  queueFailed: false,
  queueLeft: false,
  behind: false,
};
const observed = (labels: string[]): Observed => ({
  issue: 7,
  open: true,
  closedAt: null,
  labels,
  assignees: [],
  status: null,
  fields: {},
  pull,
});
const made: RunRow = {
  run: 1,
  job: "implement",
  owner: null,
  pr: null,
  sha: null,
  requestedAt: NOW - 3000,
  firedAt: NOW - 3000,
  claimedAt: NOW - 2000,
  aliveAt: null,
  end: "pr-created",
  endedAt: NOW - 1000,
  madePr: 20,
};
const ledger: Ledger = { ...emptyLedger(7), runs: [made] };
const GO = [LABELS.implement, LABELS.working];
const decide = (l: Ledger, labels: string[], resume: Resume, now = NOW) =>
  plan(l, observed(labels), now, { resume });

it("続けてよければ、合図を残してまとまりを閉じ、次の見直しで 1 回だけ起動する", () => {
  const first = decide(ledger, GO, "go");
  assert.deepEqual([first.phase, first.wait, first.nextAt], ["implement-wait", null, NOW + 1]);
  assert.deepEqual(first.actions, [
    { type: "close", issue: 7, continued: true },
    { type: "labels", issue: 7, add: [], remove: [LABELS.working] },
  ]);
  assert.equal(gateState(first, ledger).turn, "waiting", "人の番と記録しない");
  const closed = applyPlan(ledger, first.actions, NOW);
  assert.equal(closed.closedAt, NOW);

  const second = decide(closed, [LABELS.implement], null, NOW + 1);
  const fires = second.actions.filter((a) => a.type === "fire");
  assert.deepEqual(
    fires.map((a) => [a.run, a.job]),
    [[2, "implement"]],
  );
  const running = applyPlan(closed, second.actions, NOW + 1);
  const again = decide(running, GO, "go", NOW + 2);
  assert.deepEqual([again.phase, again.actions], ["implementing", []]);
});

it("合図が無いか、続けてよいと言われなければ、人待ち pr-merged", () => {
  for (const [labels, resume] of [
    [[LABELS.working], "go"],
    [GO, null],
    [GO, "hold"],
  ] as const) {
    assert.equal(decide(ledger, [...labels], resume).wait, "pr-merged");
  }
});

it("人が pr-merged を解いた後は、続けてよくても続けない", () => {
  const held = applyPlan(ledger, decide(ledger, GO, null).actions, NOW);
  const waits = held.waits.map((w) => ({ ...w, labelWrittenAt: NOW }));
  const after = decide({ ...held, waits }, GO, "go", NOW + 1);
  assert.equal(after.phase, "human-driven");
  assert.ok(!after.actions.some((a) => a.type === "close" && a.continued === true));
});

it("続けると決めた後、起動する前に止めることになれば、合図を外して人を待つ", () => {
  const closed = { ...ledger, closedAt: NOW };
  const held = decide(closed, [LABELS.implement], "hold", NOW + 1);
  assert.equal(held.wait, "pr-merged");
  assert.ok(!held.actions.some((a) => a.type === "fire"));
  assert.deepEqual(
    held.actions.find((a) => a.type === "labels"),
    { type: "labels", issue: 7, add: [LABELS.help], remove: [LABELS.implement] },
  );
});

it("コメントは、残りと次にすることを並べ、AI の書いた文を呼び出しやタグとして働かせない", () => {
  const remaining = { criteria: ["@team に\n知らせる"], next: "<b>作る", files: [], human: false };
  const going = continuedNote(3, 2, remaining);
  assert.match(going, /^<!-- routines-metrics:continued run=3 -->\n/u);
  assert.match(going, /2 回め。2 回まで/u);
  assert.ok(going.includes("- @\u200Bteam に 知らせる") && going.includes("<\u200Bb>作る"));

  const held = heldBackNote(3, "limit", remaining);
  assert.match(held, /理由: 人が合図を付けてから自動で続けるのは 2 回まで/u);
  assert.ok(held.includes("  - @\u200Bteam に 知らせる"));
  assert.ok(!heldBackNote(3, "no-remaining", null).includes("残っている受入条件"));
});
