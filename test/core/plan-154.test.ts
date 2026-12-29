/**
 * 前の決まりのテストが確かめていた場面のうち、plan のテスト
 * （plan-table-r.test.ts・plan-table-spbet.test.ts・plan-review.test.ts・plan-136.test.ts・plan-147.test.ts・plan-ledger.test.ts）に無かったものを、plan の場面として確かめる。
 * plan の決め方は変えない（今の決め方で、前の決まりと同じ答えになることを確かめる）。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  plan,
  type Ledger,
  type Plan,
  type RunRow,
  type WaitRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { MAX_FIXES, START_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import type { Check } from "../../src/github/core/check-state.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;

const check = (state: Check["state"], completedAt: number | null = null): Check => ({
  state,
  completedAt,
});
const PASS = (at: number) => check("success", at);
const FAIL = (at: number) => check("failure", at);
const PENDING = check("pending");

const GO = [LABELS.implement];
const WORKING = [...GO, LABELS.working];

const pull = (o: Partial<ObservedPull> = {}): ObservedPull => ({
  number: 20,
  state: "open",
  draft: true,
  headSha: "a1",
  closedAt: null,
  ci: PENDING,
  review: PENDING,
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
  labels: [],
  assignees: [],
  status: null,
  fields: {},
  pull: null,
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

const ledger = (runs: RunRow[] = [], waits: WaitRow[] = []): Ledger => ({
  issue: ISSUE,
  runs,
  waits,
  heads: [{ pr: 20, sha: "a1", firstSeenAt: T0 + 30 * MIN }],
  closedAt: null,
});

/** 実装の回が PR を作って終えた */
const implemented = run({
  run: 1,
  job: "implement",
  end: "pr-created",
  endedAt: T0 + 30 * MIN,
  madePr: 20,
});

const fires = (p: Plan) => p.actions.filter((a) => a.type === "fire");
const waitOf = (p: Plan) => p.actions.find((a) => a.type === "wait");

describe("Approve 待ち（前の決まりの approval.test.ts・fix.test.ts から）", () => {
  it("Ready から 11 時間 Approve が無くても、人待ちにしない（期限を持たない）", () => {
    const o = observed({
      labels: WORKING,
      pull: pull({ draft: false, ci: PASS(T0 + HOUR), review: PASS(T0 + HOUR) }),
    });
    const p = plan(ledger([implemented]), o, T0 + 12 * HOUR);
    assert.equal(p.phase, "approve-wait");
    assert.equal(p.nextAt, null);
    assert.equal(waitOf(p), undefined);
    assert.deepEqual(fires(p), []);
  });
});

describe("直しの回（前の決まりの fix.test.ts・harden.test.ts から）", () => {
  it(`今の PR で直しが ${MAX_FIXES} 回続き、見直しも済んだ後に、また落ちた → 直しを起動せず人待ち（直しの上限）`, () => {
    const fixes = Array.from({ length: MAX_FIXES }, (_, i) =>
      run({
        run: i + 2,
        job: "fix",
        pr: 20,
        sha: `f${i}`,
        requestedAt: T0 + (i + 1) * HOUR,
        firedAt: T0 + (i + 1) * HOUR,
        claimedAt: T0 + (i + 1) * HOUR + MIN,
        end: "fixed",
        endedAt: T0 + (i + 1) * HOUR + 20 * MIN,
      }),
    );
    const reassessed = run({
      run: MAX_FIXES + 2,
      job: "reassess",
      pr: 20,
      sha: "f8",
      requestedAt: T0 + 8 * HOUR,
      firedAt: T0 + 8 * HOUR,
      claimedAt: T0 + 8 * HOUR + MIN,
      end: "fixed",
      endedAt: T0 + 8 * HOUR + 20 * MIN,
    });
    const o = observed({ labels: WORKING, pull: pull({ headSha: "a9", ci: FAIL(T0 + 9 * HOUR) }) });
    const p = plan(ledger([implemented, ...fixes, reassessed]), o, T0 + 10 * HOUR);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "fix-limit");
    assert.deepEqual(fires(p), []);
  });

  it("直しの回の間に PR がマージされずに閉じた → 回が生きている間は回に任せ、終えた後は人待ち（PR が閉じた）", () => {
    const fixing = run({
      run: 2,
      job: "fix",
      pr: 20,
      sha: "a1",
      requestedAt: T0 + HOUR,
      firedAt: T0 + HOUR,
      claimedAt: T0 + HOUR + MIN,
    });
    const o = observed({
      labels: WORKING,
      pull: pull({ state: "closed", closedAt: T0 + HOUR + 5 * MIN }),
    });
    // 前の決まりはすぐ人の番にした。plan は、生きている直しの回に任せる（直しを出し直さない）
    const alive = plan(ledger([implemented, fixing]), o, T0 + HOUR + 6 * MIN);
    assert.equal(alive.phase, "fixing");
    assert.deepEqual(fires(alive), []);
    const ended = { ...fixing, end: "fixed" as const, endedAt: T0 + HOUR + 10 * MIN };
    const done = plan(ledger([implemented, ended]), o, T0 + HOUR + 11 * MIN);
    assert.equal(done.phase, "human-wait");
    assert.equal(done.wait, "pr-closed");
    assert.deepEqual(fires(done), []);
    // 回が黙った後（期限切れ）の答えは、前の決まりと違う（直しを出し直す）ので、ここでは確かめない
  });

  it("直しの回が問いで止まった → 答え待ちの人待ち", () => {
    const fixing = run({
      run: 2,
      job: "fix",
      pr: 20,
      sha: "a1",
      requestedAt: T0 + HOUR,
      firedAt: T0 + HOUR,
      claimedAt: T0 + HOUR + MIN,
      end: "blocked",
      endedAt: T0 + HOUR + 10 * MIN,
    });
    const o = observed({ labels: WORKING, pull: pull({ ci: FAIL(T0 + 50 * MIN) }) });
    const p = plan(ledger([implemented, fixing]), o, T0 + HOUR + 11 * MIN);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "answer");
    assert.deepEqual(fires(p), []);
  });
});

describe("リファインメントの回（前の決まりの refine.test.ts から）", () => {
  it("リファインメントの回が失敗した → 人待ち（Routine の失敗）。出し直さない", () => {
    const refining = run({ run: 1, job: "refine", end: "failed", endedAt: T0 + 10 * MIN });
    const p = plan(
      { ...ledger([refining]), heads: [] },
      observed({ labels: [LABELS.working] }),
      T0 + 11 * MIN,
    );
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "routine-failed");
    assert.deepEqual(fires(p), []);
  });
});

describe("待ち・起動を待つ回（前の決まりの turn.test.ts・run.test.ts から）", () => {
  it("待ち（関門の前）に人が state:needs-help を付けた → 人待ち（人が止めた）。起動しない", () => {
    const p = plan({ ...ledger(), heads: [] }, observed({ labels: [...GO, LABELS.help] }), T0, {
      room: true,
    });
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "human");
    assert.deepEqual(fires(p), []);
  });

  it("起動を待っている（まだ起動していない）回は、取るまでの期限で出し直さない", () => {
    const waitingFire = run({ run: 1, job: "implement", firedAt: null, claimedAt: null });
    const p = plan(
      { ...ledger([waitingFire]), heads: [] },
      observed({ labels: GO }),
      T0 + START_DEADLINE_MS + 5 * MIN,
    );
    assert.equal(p.phase, "implementing");
    assert.deepEqual(fires(p), []);
    assert.equal(waitOf(p), undefined);
  });
});
