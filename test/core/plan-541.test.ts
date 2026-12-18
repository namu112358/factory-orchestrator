/**
 * Issue #541: PR を開いた実装の回が /done を送らないとき、PR を係が初めて見てから HANDOVER_GRACE_MS だけ任せ、過ぎたら係が
 * 引き取る（回を pr-created で終えて PR を結び、PR の事実で決める）。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  applyPlan,
  emptyLedger,
  finished,
  ownerOfRun,
} from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type HeadRow,
  type Ledger,
  type Plan,
  type PlanAction,
  type RunRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { AI_DEADLINE_MS, HANDOVER_GRACE_MS } from "../../src/flow/core/rules.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 18, 0, 0, 0);
const MIN = 60_000;
const ISSUE = 7;
const WORKING = [LABELS.ready, LABELS.auto, LABELS.inProgress];
/** 回が PR を作って、係が初めてその PR を見た時刻 */
const SEEN = T0 + 2 * MIN;
const DUE = SEEN + HANDOVER_GRACE_MS;

const observed = (o: Partial<Observed> = {}): Observed => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels: WORKING,
  assignees: [],
  status: null,
  fields: {},
  pull: null,
  ...o,
});

const pull = (o: Partial<ObservedPull> = {}): ObservedPull => ({
  number: 20,
  state: "open",
  draft: true,
  headSha: "a1",
  closedAt: null,
  ci: { state: "failure", completedAt: SEEN },
  review: { state: "success", completedAt: SEEN },
  changesRequestedAt: null,
  conflict: false,
  reopenedAt: null,
  conflictPending: false,
  queueFailed: false,
  queueLeft: false,
  behind: false,
  ...o,
});

const implementing: RunRow = {
  run: 1,
  job: "implement",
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
};

const ledger = (run: Partial<RunRow> = {}, heads: HeadRow[] = []): Ledger => ({
  ...emptyLedger(ISSUE),
  runs: [{ ...implementing, ...run }],
  heads: [{ pr: 20, sha: "a1", firstSeenAt: SEEN }, ...heads],
});

const ofType = <K extends PlanAction["type"]>(p: Plan, type: K) =>
  p.actions.filter((a): a is Extract<PlanAction, { type: K }> => a.type === type);

describe("PR を開いた実装の回が /done を送らない: 猶予の中は回に任せる", () => {
  it("CI が落ちても直しを起動せず、通っても Ready にしない。次の見直しは猶予の終わり", () => {
    const failing = plan(ledger(), observed({ pull: pull() }), DUE - 1);
    assert.equal(failing.phase, "review-wait");
    assert.deepEqual(ofType(failing, "fire"), []);
    assert.deepEqual(ofType(failing, "end-run"), []);
    assert.equal(failing.nextAt, DUE);
    const passing = plan(
      ledger(),
      observed({ pull: pull({ ci: { state: "success", completedAt: SEEN } }) }),
      DUE - 1,
    );
    assert.deepEqual(ofType(passing, "ready"), []);
  });

  it("PR を初めて見た見直しで、猶予が始まる（頭の commit を覚え、次の見直しは今から猶予の後）", () => {
    const now = T0 + 3 * MIN;
    const p = plan({ ...ledger(), heads: [] }, observed({ pull: pull() }), now);
    assert.equal(p.phase, "review-wait");
    assert.equal(ofType(p, "see-head").length, 1);
    assert.equal(p.nextAt, now + HANDOVER_GRACE_MS);
  });

  it("人が引き取ったら（implement:interactive）、今どおり回を「止めた」で終える", () => {
    const p = plan(
      ledger(),
      observed({ labels: [...WORKING, LABELS.interactive], pull: pull() }),
      DUE - 1,
    );
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(
      ofType(p, "end-run").map((a) => a.end),
      ["stopped"],
    );
  });
});

describe("猶予が切れたら、係が引き取る", () => {
  it("回を pr-created で終えて PR を結び、CI の失敗なら直しを起動する。実装は出し直さない", () => {
    const p = plan(ledger(), observed({ pull: pull() }), DUE);
    assert.deepEqual(ofType(p, "end-run"), [
      { type: "end-run", issue: ISSUE, run: 1, end: "pr-created", at: DUE },
    ]);
    assert.deepEqual(ofType(p, "bind-pr"), [{ type: "bind-pr", issue: ISSUE, run: 1, pr: 20 }]);
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(
      ofType(p, "fire").map((a) => a.job),
      ["fix"],
    );
  });

  it("土台と衝突していれば（CI は動かない）、直しを起動する", () => {
    const p = plan(
      ledger(),
      observed({ pull: pull({ ci: { state: "none", completedAt: null }, conflict: true }) }),
      DUE,
    );
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(
      ofType(p, "fire").map((a) => a.job),
      ["fix"],
    );
  });

  it("すべて通っていれば、Ready にする", () => {
    const p = plan(
      ledger(),
      observed({ pull: pull({ ci: { state: "success", completedAt: SEEN } }) }),
      DUE,
    );
    assert.equal(p.phase, "approve-wait");
    assert.equal(ofType(p, "ready").length, 1);
  });

  it("頭の commit が替わっても、生存の知らせが来ても、猶予は延びない", () => {
    const l = ledger({ aliveAt: DUE - 1 }, [{ pr: 20, sha: "a2", firstSeenAt: DUE - 1 }]);
    const p = plan(l, observed({ pull: pull({ headSha: "a2" }) }), DUE);
    assert.equal(ofType(p, "end-run").length, 1);
    assert.equal(p.phase, "fix-wait");
  });

  it("引き取った回は、/owner が stale を答え、遅れて届いた /done を受けない", () => {
    const p = plan(ledger(), observed({ pull: pull() }), DUE);
    const after = applyPlan(ledger(), p.actions, DUE);
    assert.equal(ownerOfRun({ run: 1, outcome: null }, after), "stale");
    assert.equal(finished(after, 1, "pr-created", DUE + 1).stale, true);
  });

  it("引き取った後に PR がマージされた・閉じた: 今の扱い（人待ち）に入り、実装を出し直さない", () => {
    const passing = pull({ ci: { state: "success", completedAt: SEEN } });
    const first = plan(ledger(), observed({ pull: passing }), DUE);
    const after = applyPlan(ledger(), first.actions, DUE);
    const merged = plan(after, observed({ pull: { ...passing, state: "merged" } }), DUE + MIN);
    assert.equal(merged.wait, "pr-merged");
    assert.deepEqual(ofType(merged, "fire"), []);
    const closed = plan(after, observed({ pull: { ...passing, state: "closed" } }), DUE + MIN);
    assert.equal(closed.wait, "pr-closed");
    assert.deepEqual(ofType(closed, "fire"), []);
  });
});

describe("着手の前からある PR（出し直した実装の回）は、取った・最後の生存から AI_DEADLINE_MS 任せる", () => {
  it("猶予では引き取らず、AI_DEADLINE_MS を過ぎたら PR の事実で決める（回は終えない）", () => {
    const l: Ledger = { ...ledger(), heads: [{ pr: 20, sha: "a1", firstSeenAt: T0 }] };
    const early = plan(l, observed({ pull: pull() }), T0 + MIN + HANDOVER_GRACE_MS);
    assert.equal(early.phase, "review-wait");
    assert.equal(early.nextAt, T0 + MIN + AI_DEADLINE_MS);
    assert.deepEqual(ofType(early, "end-run"), []);
    const late = plan(l, observed({ pull: pull() }), T0 + MIN + AI_DEADLINE_MS);
    assert.equal(late.phase, "fix-wait");
    assert.deepEqual(ofType(late, "end-run"), []);
  });
});
