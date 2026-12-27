/**
 * AI が作った PR がマージされたのに Issue が開いたまま。
 * - AI の回が作った PR がマージ済みで Issue が開いていれば、人待ち pr-merged（state:needs-help）にして知らせる。台帳のまとまりは閉じない
 * - 自動では解かない。人が state:needs-help を外すと解け、同じ回・頭では出し直さず、next:implement が外れたのを見てまとまりを閉じる
 * - 人が Issue を閉じたら済み。人が作った PR（台帳に implement の回が無い）には当てない
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type Plan,
  type PlanAction,
  type RunRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";
import { REASON_TEXT } from "../../src/slack/core/slack.ts";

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

const pullOf = (o: Partial<ObservedPull> = {}): ObservedPull => ({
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

/** AI の実装の回が PR #20 を作って終えた台帳 */
const implemented: Ledger = {
  ...emptyLedger(ISSUE),
  runs: [
    run({
      run: 2,
      job: "implement",
      requestedAt: T0 + 20 * MIN,
      end: "pr-created",
      endedAt: T0 + HOUR,
      madePr: 20,
    }),
  ],
};

const labelWrites = (p: Plan) =>
  p.actions.filter((a): a is Extract<PlanAction, { type: "labels" }> => a.type === "labels");
const types = (p: Plan) => p.actions.map((a) => a.type);
const fires = (p: Plan) => p.actions.filter((a) => a.type === "fire");

/** 1 回見直して、台帳と GitHub への書き込み（ラベル）を当てる。理由のラベルは書き終えたものとする */
function step(l: Ledger, o: Observed, now: number) {
  const p = plan(l, o, now);
  let labels = [...o.labels];
  for (const a of labelWrites(p)) {
    labels = [...labels.filter((x) => !a.remove.includes(x)), ...a.add];
  }
  const applied = applyPlan(l, p.actions, now);
  const ledger: Ledger = {
    ...applied,
    waits: applied.waits.map((w) =>
      w.releasedAt === null && w.labelWrittenAt === null ? { ...w, labelWrittenAt: now } : w,
    ),
  };
  return { p, ledger, observed: { ...o, labels } };
}

describe("AI が作った PR がマージされ、Issue が開いたまま（Issue #310）", () => {
  const o = observed({ labels: [...GO, LABELS.working], pull: pullOf() });
  const now = T0 + 3 * HOUR;

  it("人待ち pr-merged にし、state:needs-help を書き、next:implement・state:working を外す。まとまりを閉じず、起動しない", () => {
    const p = plan(implemented, o, now);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "pr-merged");
    assert.deepEqual(fires(p), []);
    assert.ok(!types(p).includes("close"));
    assert.deepEqual(
      p.actions.find((a) => a.type === "wait"),
      {
        type: "wait",
        issue: ISSUE,
        reason: "pr-merged",
        labelWritten: false,
        run: 2,
        sha: "a1",
      },
    );
    const [w] = labelWrites(p);
    assert.deepEqual(w.add, [LABELS.help]);
    assert.deepEqual(
      w.remove.toSorted(byCodeUnit),
      [LABELS.working, LABELS.implement].toSorted(byCodeUnit),
    );
  });

  it("ほかの理由と区別できる: マージされずに閉じた AI が作った PR は pr-closed、Slack の文も別", () => {
    const closed = plan(implemented, { ...o, pull: pullOf({ state: "closed" }) }, now);
    assert.equal(closed.wait, "pr-closed");
    assert.notEqual(REASON_TEXT["pr-merged"], REASON_TEXT["pr-closed"]);
    assert.equal(REASON_TEXT["pr-merged"], "PR はマージされたが Issue が開いたまま");
  });

  it("人待ちの間は、state:needs-help が付いたまま待つ（自動では解かない・書かない・閉じない）", () => {
    const first = step(implemented, o, now);
    const held = plan(first.ledger, first.observed, now + HOUR);
    assert.equal(held.phase, "human-wait");
    assert.equal(held.wait, "pr-merged");
    assert.deepEqual(held.actions, []);
  });

  it("人が next:implement を付け直しても、人待ちの間は外す", () => {
    const first = step(implemented, o, now);
    const readded = { ...first.observed, labels: [...first.observed.labels, LABELS.implement] };
    const p = plan(first.ledger, readded, now + HOUR);
    assert.equal(p.wait, "pr-merged");
    assert.deepEqual(labelWrites(p), [
      { type: "labels", issue: ISSUE, add: [], remove: [LABELS.implement] },
    ]);
  });

  it("人が state:needs-help を外すと解け、同じ回・頭では出し直さず、next:implement が外れたのを見てまとまりを閉じる", () => {
    const first = step(implemented, o, now);
    const released = {
      ...first.observed,
      labels: first.observed.labels.filter((l) => l !== LABELS.help),
    };
    const second = step(first.ledger, released, now + HOUR);
    assert.equal(second.p.phase, "human-driven");
    assert.equal(second.p.wait, null);
    assert.deepEqual(second.p.actions, [
      { type: "unwait", issue: ISSUE, labelCleared: true },
      { type: "close", issue: ISSUE },
    ]);
    assert.equal(second.ledger.closedAt, now + HOUR);
    // その後の見直し: 何もしない（出し直さない・Issue は閉じない）
    const third = plan(second.ledger, second.observed, now + 2 * HOUR);
    assert.equal(third.phase, "human-driven");
    assert.deepEqual(third.actions, []);
    // 人が着手の合図を付け直した: 新しいまとまりとして実装を起動する
    const again = plan(second.ledger, { ...second.observed, labels: GO }, now + 3 * HOUR);
    assert.equal(again.phase, "implement-wait");
    assert.equal(fires(again).length, 1);
  });

  it("人が解いたときに next:implement が付け直されていれば、外すだけでまとまりを閉じず、起動もしない", () => {
    const first = step(implemented, o, now);
    const second = step(first.ledger, { ...first.observed, labels: GO }, now + HOUR);
    assert.equal(second.p.phase, "human-driven");
    assert.equal(second.p.wait, null);
    assert.deepEqual(second.p.actions, [
      { type: "unwait", issue: ISSUE, labelCleared: true },
      { type: "labels", issue: ISSUE, add: [], remove: [LABELS.implement] },
    ]);
  });

  it("人が Issue を閉じたら済みになる（人待ちの間でも）", () => {
    const first = step(implemented, o, now);
    const done = plan(first.ledger, { ...first.observed, open: false }, now + HOUR);
    assert.equal(done.phase, "done");
    assert.ok(types(done).includes("unwait"));
    assert.ok(types(done).includes("close"));
    const direct = plan(implemented, { ...o, open: false }, now);
    assert.equal(direct.phase, "done");
  });

  it("人が作った PR（台帳に implement の回が無い）がマージされても、pr-merged にしない", () => {
    const none = plan(emptyLedger(ISSUE), observed({ labels: GO, pull: pullOf() }), now);
    assert.notEqual(none.wait, "pr-merged");
    const refined: Ledger = {
      ...emptyLedger(ISSUE),
      runs: [run({ run: 1, job: "refine", end: "refined", endedAt: T0 + 10 * MIN })],
    };
    const p = plan(refined, observed({ labels: GO, pull: pullOf() }), now);
    assert.notEqual(p.wait, "pr-merged");
  });
});
