/**
 * 閉じて開き直した AI が作った PR。
 * - 人が閉じて開き直した PR は、新しい commit が積まれるまで Mergify の列に戻らない。チェックが通っていて、開き直した後に
 *   頭の commit が替わっていなければ、Approve 待ちにせず人待ち（reopened・state:needs-help）にする
 * - 頭が替わる・PR が閉じる・直しが要る・チェックが止まると自動で解く（同じ頭で CI が走り直す pending では解かない）。人が state:needs-help を外しても解け、同じ頭では出し直さない
 * - 開き直した PR は関門に通さない（枠を 1 つ超えたままにする。超えている間は新しく起動しない）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  planAll,
  type Ledger,
  type Plan,
  type PlanAction,
  type RunRow,
  type WaitRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import {
  needsReopenRead,
  type Observed,
  type ObservedPull,
} from "../../src/github/core/observe.ts";
import { parseNaming } from "../../src/repository/core/naming.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const WORKING = [LABELS.implement, LABELS.working];
const PASS = { state: "success", completedAt: T0 + HOUR } as const;
const PENDING = { state: "pending", completedAt: null } as const;
const FAIL = { state: "failure", completedAt: T0 + HOUR } as const;
const CANCELLED = { state: "cancelled", completedAt: T0 + HOUR } as const;
/** 頭の commit a1 を最初に見た時刻 */
const SEEN = T0 + 30 * MIN;
const REOPENED = T0 + 2 * HOUR;
const NOW = T0 + 3 * HOUR;

const pull = (o: Partial<ObservedPull> = {}): ObservedPull => ({
  number: 20,
  state: "open",
  draft: false,
  headSha: "a1",
  closedAt: null,
  ci: PASS,
  review: PASS,
  changesRequestedAt: null,
  conflict: false,
  reopenedAt: null,
  conflictPending: false,
  queueFailed: false,
  queueLeft: false,
  behind: false,
  ...o,
});

const observed = (o: Partial<Observed> = {}): Observed => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels: WORKING,
  assignees: [],
  status: null,
  fields: {},
  pull: pull(),
  ...o,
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

/** AI の実装の回が PR 20 を作って終え、頭の commit a1 を SEEN に見た台帳 */
const ledger = (waits: WaitRow[] = [], issue = ISSUE): Ledger => ({
  ...emptyLedger(issue),
  runs: [run({ run: 1, job: "implement", end: "pr-created", endedAt: SEEN, madePr: 20 })],
  waits,
  heads: [{ pr: 20, sha: "a1", firstSeenAt: SEEN }],
});

/** オーケストレーターが入れた人待ち reopened（ラベルは書き終えた） */
const reopenedWait = (o: Partial<WaitRow> = {}): WaitRow => ({
  reason: "reopened",
  since: NOW,
  labelWrittenAt: NOW + MIN,
  releasedAt: null,
  labelClearedAt: null,
  run: null,
  sha: "a1",
  toldAt: null,
  ...o,
});

const types = (p: Plan) => p.actions.map((a) => a.type);
const firstOf = <K extends PlanAction["type"]>(p: Plan, type: K) =>
  p.actions.find((a): a is Extract<PlanAction, { type: K }> => a.type === type);
const fires = (p: Plan) => p.actions.filter((a) => a.type === "fire");

describe("開き直した後に頭の commit が替わっていない AI が作った PR", () => {
  it("チェックが通っていれば human-wait・wait: reopened。state:needs-help を書き、Ready は頼まない", () => {
    const p = plan(ledger(), observed({ pull: pull({ reopenedAt: REOPENED, draft: true }) }), NOW);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "reopened");
    assert.deepEqual(firstOf(p, "wait"), {
      type: "wait",
      issue: ISSUE,
      reason: "reopened",
      labelWritten: false,
      run: null,
      sha: "a1",
    });
    assert.deepEqual(firstOf(p, "labels")?.add, [LABELS.help]);
    assert.ok(!types(p).includes("ready"));
    assert.deepEqual(fires(p), []);
  });

  it("頭を見た時刻と開き直した時刻が同じでも、替わっていないとみなす", () => {
    const p = plan(ledger(), observed({ pull: pull({ reopenedAt: SEEN }) }), NOW);
    assert.equal(p.wait, "reopened");
  });

  it("開き直した後に頭が替わった（headSeenAt > reopenedAt）・開き直していない → これまでどおり Approve 待ち", () => {
    const later = plan(ledger(), observed({ pull: pull({ reopenedAt: SEEN - MIN }) }), NOW);
    assert.equal(later.phase, "approve-wait");
    assert.equal(later.wait, null);
    const never = plan(ledger(), observed({ pull: pull({ draft: true }) }), NOW);
    assert.equal(never.phase, "approve-wait");
    assert.ok(types(never).includes("ready"));
    // 頭を初めて見た見直し（オーケストレーターが見た時刻は今）も、開き直しの後に替わったものとする
    const fresh = plan(
      ledger(),
      observed({ pull: pull({ headSha: "b2", reopenedAt: REOPENED }) }),
      NOW,
    );
    assert.equal(fresh.phase, "approve-wait");
  });

  it("チェックが通っていなければ、開き直していても人待ちにしない（レビュー待ち・直しの待ちのまま）", () => {
    const pending = plan(
      ledger(),
      observed({ pull: pull({ reopenedAt: REOPENED, ci: PENDING }) }),
      NOW,
    );
    assert.equal(pending.phase, "review-wait");
    const failing = plan(
      ledger(),
      observed({ pull: pull({ reopenedAt: REOPENED, changesRequestedAt: T0 + HOUR }) }),
      NOW,
    );
    assert.equal(failing.phase, "fix-wait");
  });
});

describe("人待ち reopened の解け方", () => {
  const holding = observed({
    labels: [...WORKING, LABELS.help],
    pull: pull({ reopenedAt: REOPENED }),
  });

  it("原因が残っていれば、人待ちのまま", () => {
    const p = plan(ledger([reopenedWait()]), holding, NOW + HOUR);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "reopened");
    assert.ok(!types(p).includes("unwait"));
  });

  it("頭の commit が替わると自動で解き、state:needs-help を外して Approve 待ちにする", () => {
    const p = plan(
      ledger([reopenedWait()]),
      { ...holding, pull: pull({ headSha: "b2", reopenedAt: REOPENED }) },
      NOW + HOUR,
    );
    assert.equal(p.phase, "approve-wait");
    assert.ok(types(p).includes("unwait"));
    assert.deepEqual(firstOf(p, "labels")?.remove, [LABELS.help]);
  });

  it("PR が閉じると自動で解く（閉じた PR の人待ちに移る）", () => {
    const p = plan(
      ledger([reopenedWait()]),
      { ...holding, pull: pull({ state: "closed", closedAt: NOW, reopenedAt: REOPENED }) },
      NOW + HOUR,
    );
    assert.ok(types(p).includes("unwait"));
    assert.equal(p.wait, "pr-closed");
  });

  it("直しが要るようになると自動で解く（チェックが落ちた）", () => {
    const p = plan(
      ledger([reopenedWait()]),
      { ...holding, pull: pull({ reopenedAt: REOPENED, ci: FAIL }) },
      NOW + HOUR,
    );
    assert.ok(types(p).includes("unwait"));
    assert.equal(p.phase, "fix-wait");
  });

  it("チェックが止まると自動で解く（cancelled）", () => {
    const p = plan(
      ledger([reopenedWait()]),
      { ...holding, pull: pull({ reopenedAt: REOPENED, ci: CANCELLED }) },
      NOW + HOUR,
    );
    assert.ok(types(p).includes("unwait"));
    assert.notEqual(p.wait, "reopened");
  });

  it("開き直しで同じ頭の CI が走り直しても（pending）解かず、通った後も人待ちのまま", () => {
    const rerun = plan(
      ledger([reopenedWait()]),
      { ...holding, pull: pull({ reopenedAt: REOPENED, ci: PENDING }) },
      NOW + HOUR,
    );
    assert.ok(!types(rerun).includes("unwait"));
    assert.equal(rerun.phase, "human-wait");
    assert.equal(rerun.wait, "reopened");
    const passedAgain = plan(ledger([reopenedWait()]), holding, NOW + 2 * HOUR);
    assert.ok(!types(passedAgain).includes("unwait"));
    assert.equal(passedAgain.phase, "human-wait");
    assert.equal(passedAgain.wait, "reopened");
  });

  it("人が state:needs-help を外しても解け、同じ頭では出し直さない（Approve 待ち）", () => {
    const o = observed({ pull: pull({ reopenedAt: REOPENED, draft: true }) });
    const released = plan(ledger([reopenedWait()]), o, NOW + HOUR);
    assert.equal(released.phase, "approve-wait");
    assert.ok(types(released).includes("unwait"));
    assert.ok(!types(released).includes("wait"));
    assert.ok(types(released).includes("ready"));
    // 解いた後の見直しでも、同じ頭では出し直さない
    const after = plan(
      ledger([reopenedWait({ releasedAt: NOW + HOUR, labelClearedAt: NOW + HOUR })]),
      o,
      NOW + 2 * HOUR,
    );
    assert.equal(after.phase, "approve-wait");
    assert.ok(!types(after).includes("wait"));
  });
});

describe("閉じて開き直す流れ（台帳を当てながら）", () => {
  it("Approve 待ち → 閉じる（pr-closed）→ 開き直す（reopened）→ 頭を替える（Approve 待ち）", () => {
    let l = ledger();
    const approve = plan(l, observed(), T0 + HOUR);
    assert.equal(approve.phase, "approve-wait");
    l = applyPlan(l, approve.actions, T0 + HOUR);

    const closed = plan(l, observed({ pull: pull({ state: "closed", closedAt: NOW }) }), NOW);
    assert.equal(closed.wait, "pr-closed");
    l = applyPlan(l, closed.actions, NOW);

    // 開き直すと pr-closed を解き、同じ見直しで reopened に入る
    const at = NOW + HOUR;
    const labels = [...WORKING, LABELS.help];
    const reopened = plan(l, observed({ labels, pull: pull({ reopenedAt: NOW + 30 * MIN }) }), at);
    assert.ok(types(reopened).includes("unwait"));
    assert.equal(reopened.phase, "human-wait");
    assert.equal(reopened.wait, "reopened");
    l = applyPlan(l, reopened.actions, at);

    // 人が空でない commit を積んだ: 新しい頭をオーケストレーターが見る → 解いて Approve 待ち
    const pushed = plan(
      l,
      observed({ labels, pull: pull({ headSha: "b2", reopenedAt: NOW + 30 * MIN }) }),
      at + HOUR,
    );
    assert.equal(pushed.phase, "approve-wait");
    assert.ok(types(pushed).includes("unwait"));
    assert.ok(types(pushed).includes("see-head"));
  });
});

describe("出来事を読むか（needsReopenRead）", () => {
  it("開いた PR のチェックが通ったときだけ読む", () => {
    assert.equal(needsReopenRead(pull()), true);
    assert.equal(needsReopenRead(null), false);
    assert.equal(needsReopenRead(pull({ state: "closed" })), false);
    assert.equal(needsReopenRead(pull({ ci: PENDING })), false);
    assert.equal(needsReopenRead(pull({ review: PENDING })), false);
    assert.equal(needsReopenRead(pull({ changesRequestedAt: T0 })), false);
    assert.equal(needsReopenRead(pull({ conflict: true })), false);
  });

  it("マージの列を使わないリポジトリでは読まない（戻る列が無いので、開き直しても止まらない）", () => {
    const { naming } = parseNaming({ MERGE_QUEUE_CHECK: "none" });
    assert.equal(needsReopenRead(pull(), naming), false);
  });
});

describe("開き直した PR と枠（関門）", () => {
  it("レビュー待ちの PR を開き直すと、関門を通さずレビュー待ちに戻り、枠を超えたままにする。超えている間は新しく起動しない", () => {
    const limits = { perOwner: 1, total: null };
    // 7: 閉じていた PR を開き直した（人待ち pr-closed を解く。チェックはまだ）
    const reopened = {
      ledger: ledger([
        {
          reason: "pr-closed",
          since: T0 + HOUR,
          labelWrittenAt: T0 + HOUR,
          releasedAt: null,
          labelClearedAt: null,
          run: null,
          sha: "a1",
          toldAt: null,
        },
      ]),
      observed: observed({
        labels: [...WORKING, LABELS.help],
        pull: pull({ ci: PENDING, review: PENDING, reopenedAt: REOPENED }),
      }),
    };
    // 8: 枠が空いた間に始まった実装の回（動いている）
    const busy = {
      ledger: {
        ...emptyLedger(8),
        runs: [
          run({ run: 1, job: "implement", requestedAt: NOW - 10 * MIN, claimedAt: NOW - 9 * MIN }),
        ],
      },
      observed: observed({ issue: 8, pull: null }),
    };
    // 9: 実装の待ち
    const waiting = {
      ledger: emptyLedger(9),
      observed: observed({ issue: 9, labels: [LABELS.implement], pull: null }),
    };
    const plans = planAll([reopened, busy, waiting], NOW, undefined, limits);
    assert.deepEqual(
      plans.map((p) => p.phase),
      ["review-wait", "implementing", "implement-wait"],
    );
    assert.ok(types(plans[0]).includes("unwait"));
    assert.deepEqual(plans.flatMap(fires), []);
  });
});
