/**
 * plan を本物で動かして見つかった小さな残り。
 * 1. マージの後に next:implement を外し終えた後で、人が付け直した next:implement は、新しいまとまりの合図として読む
 * 2. 見直しが読まないチェックの終わりでは見直さない（readsCheck）
 * 3. 閉じた Issue（終わり）では、next:implement・next:human も外す
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { labelDiff, labelOf } from "../../src/director/core/label-of.ts";
import { applyPlan, emptyLedger, readyCleared } from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type Plan,
  type PlanAction,
  type RunRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { PULLFROG_APP_SLUG, PULLFROG_CHECK_NAME } from "../../src/flow/core/rules.ts";
import { readsCheck, type Observed, type ObservedPull } from "../../src/github/core/observe.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const GO = [LABELS.implement];

const observed = (o: Partial<Observed> = {}): Observed => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels: [],
  assignees: [],
  status: null,
  fields: {},
  pull: null,
  ...o,
});

const merged = (): ObservedPull => ({
  number: 20,
  state: "merged",
  draft: false,
  headSha: "a1",
  closedAt: T0 + 2 * HOUR,
  ci: { state: "success", completedAt: T0 + HOUR },
  review: { state: "success", completedAt: T0 + HOUR },
  changesRequestedAt: null,
  conflict: false,
  reopenedAt: null,
  conflictPending: false,
  queueFailed: false,
  queueLeft: false,
  behind: false,
});

const run = (o: Partial<RunRow> & Pick<RunRow, "run" | "job">): RunRow => ({
  owner: null,
  pr: null,
  sha: null,
  requestedAt: T0,
  firedAt: T0,
  claimedAt: T0 + MIN,
  aliveAt: null,
  end: null,
  endedAt: null,
  madePr: null,
  ...o,
});

const labelWrites = (p: Plan) =>
  p.actions.filter((a): a is Extract<PlanAction, { type: "labels" }> => a.type === "labels");
const fires = (p: Plan) =>
  p.actions.filter((a): a is Extract<PlanAction, { type: "fire" }> => a.type === "fire");

describe("1. マージの後の next:implement の付け直し", () => {
  const l: Ledger = {
    ...emptyLedger(ISSUE),
    runs: [
      run({
        run: 1,
        job: "implement",
        end: "pr-created",
        endedAt: T0 + HOUR,
        madePr: 20,
      }),
    ],
  };
  const now = T0 + 3 * HOUR;

  it("マージの後の見直しは next:implement を外し、まだ閉じない（まず人待ち pr-merged。Issue #310）", () => {
    const p = plan(l, observed({ labels: [...GO, LABELS.working], pull: merged() }), now);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "pr-merged");
    assert.deepEqual(labelWrites(p)[0]?.add, [LABELS.help]);
    assert.deepEqual(
      labelWrites(p)[0]?.remove.toSorted(byCodeUnit),
      [LABELS.working, LABELS.implement].toSorted(byCodeUnit),
    );
    assert.ok(!p.actions.some((a) => a.type === "close"));
  });

  it("外し終えたら台帳のまとまりを閉じ、その後に人が付け直した next:implement は新しいまとまりの合図として読む", () => {
    const closed = readyCleared(l, [LABELS.working, LABELS.implement], "human-driven", now + MIN);
    assert.equal(closed.closedAt, now + MIN);
    // 閉じる前の台帳のままだと、付け直した next:implement を、もう一度外してしまう
    const before = plan(l, observed({ labels: GO, pull: merged() }), now + 2 * MIN);
    assert.deepEqual(labelWrites(before)[0]?.remove, [LABELS.implement]);
    // 閉じた台帳では、外さずに実装を起動する
    const after = plan(closed, observed({ labels: GO, pull: merged() }), now + 2 * MIN);
    assert.equal(after.phase, "implement-wait");
    assert.deepEqual(labelWrites(after), []);
    assert.deepEqual(
      fires(after).map((f) => f.run),
      [2],
    );
  });

  it("ほかの書き込みでは閉じない（next:implement を外していない・人が進めているでない・このまとまりに回が無い）", () => {
    assert.equal(readyCleared(l, [LABELS.working], "human-driven", now), l);
    assert.equal(readyCleared(l, [LABELS.implement], "done", now), l);
    const fresh = applyPlan(l, [{ type: "close", issue: ISSUE }], now);
    assert.equal(readyCleared(fresh, [LABELS.implement], "human-driven", now + MIN), fresh);
  });
});

describe("2. 見直しが読まないチェック（readsCheck）", () => {
  it("CI のまとめの名前と、Pullfrog の App が付けた合否だけを読む", () => {
    assert.ok(readsCheck({ name: DEFAULT_NAMING.ciChecks[0], appSlug: "github-actions" }));
    assert.ok(readsCheck({ name: PULLFROG_CHECK_NAME, appSlug: PULLFROG_APP_SLUG }));
    assert.ok(!readsCheck({ name: PULLFROG_CHECK_NAME, appSlug: "someone-else" }));
    assert.ok(!readsCheck({ name: "pullfrog", appSlug: PULLFROG_APP_SLUG }));
    assert.ok(!readsCheck({ name: "Summary", appSlug: "mergify" }));
  });
});

describe("3. 閉じた Issue の進め方のラベル", () => {
  it("終わりでは、next:refine・next:implement・next:human と state:working を外す", () => {
    const want = labelOf("done", null);
    const labels = [LABELS.implement, LABELS.human, LABELS.refine, LABELS.working];
    assert.deepEqual(
      labelDiff(want, labels).remove.toSorted(byCodeUnit),
      labels.toSorted(byCodeUnit),
    );
  });

  it("AI の回の後に閉じた Issue: plan が next:implement を外す。開き直しても、人が付け直すまで起動しない", () => {
    const l: Ledger = {
      ...emptyLedger(ISSUE),
      runs: [run({ run: 1, job: "implement", end: "pr-created", endedAt: T0 + HOUR, madePr: 20 })],
    };
    const now = T0 + 3 * HOUR;
    const p = plan(l, observed({ open: false, labels: [...GO, LABELS.working] }), now);
    assert.equal(p.phase, "done");
    assert.deepEqual(labelWrites(p)[0]?.remove.toSorted(byCodeUnit), [
      LABELS.implement,
      LABELS.working,
    ]);
    const closed = applyPlan(l, p.actions, now);
    const reopened = plan(closed, observed({ labels: [] }), now + HOUR);
    assert.equal(reopened.phase, "human-driven");
    assert.deepEqual(fires(reopened), []);
  });
});
