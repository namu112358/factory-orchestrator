/**
 * 直しが上限に達したら、人の番の前に AI の見直し（仕事 reassess）を挟む。
 * - 直しが MAX_FIXES 回続いた後に、また落ちたら、見直しを起動する
 * - 見直しを決めて終えた（fixed・pr-created）回が MAX_REASSESS に達した後は、今までどおり人待ち fix-limit
 * - 作り直した（pr-created）PR を今の PR として結び、その PR の直しを 0 から数える
 * - blocked（人に渡す）で止まった見直しは、人が答えたら同じ頭でも続ける
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { gateWork } from "../../src/director/core/gate.ts";
import { emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type Plan,
  type PlanAction,
  type RunRow,
  type WaitRow,
} from "../../src/director/core/plan.ts";
import { outcomeFits } from "../../src/dispatch/core/run.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { MAX_FIXES, MAX_REASSESS } from "../../src/flow/core/rules.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 21, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 9;
const WORKING = [LABELS.implement, LABELS.working];
const PASS = { state: "success", completedAt: T0 } as const;
const FAIL = { state: "failure", completedAt: T0 } as const;

const pull = (o: Partial<ObservedPull> = {}): ObservedPull => ({
  number: 20,
  state: "open",
  draft: true,
  headSha: "h9",
  closedAt: null,
  ci: FAIL,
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
  requestedAt: T0 + o.run * HOUR,
  firedAt: T0 + o.run * HOUR,
  claimedAt: T0 + o.run * HOUR + MIN,
  aliveAt: null,
  end: null,
  endedAt: T0 + o.run * HOUR + 20 * MIN,
  madePr: null,
  ...o,
});

const implemented = run({ run: 1, job: "implement", end: "pr-created", madePr: 20 });
/** PR 20 で、直しが上限まで続いた回（run 2〜） */
const fixes = Array.from({ length: MAX_FIXES }, (_, i) =>
  run({ run: i + 2, job: "fix", pr: 20, sha: `f${i}`, end: "fixed" }),
);
const nextRun = MAX_FIXES + 2;

const ledger = (more: RunRow[] = [], waits: WaitRow[] = []): Ledger => ({
  ...emptyLedger(ISSUE),
  runs: [implemented, ...fixes, ...more],
  waits,
  heads: [{ pr: 20, sha: "h9", firstSeenAt: T0 }],
});

const fires = (p: Plan) =>
  p.actions
    .filter((a): a is Extract<PlanAction, { type: "fire" }> => a.type === "fire")
    .map((f) => [f.job, f.pr, f.sha]);
const NOW = T0 + 24 * HOUR;

describe("直しが上限に達した後の見直し", () => {
  it(`直しが ${MAX_FIXES} 回続いた後に、また落ちた → 人待ちにせず、見直しを起動する（今の PR と頭を渡す）`, () => {
    const p = plan(ledger(), observed(), NOW);
    assert.equal(p.phase, "fix-wait");
    assert.equal(p.job, "reassess");
    assert.equal(p.wait, null);
    assert.deepEqual(fires(p), [["reassess", 20, "h9"]]);
    assert.ok(!p.actions.some((a) => a.type === "wait"));
  });

  it("見直しは直しの枠で数え、関門に空きが無ければ待ちのまま起動しない", () => {
    assert.equal(gateWork({ phase: "fix-wait", job: "reassess" }), "fix");
    const p = plan(ledger(), observed(), NOW, { room: false });
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(fires(p), []);
  });

  it("見直しの回が動いている間は直しの中（ほかの回を起動しない）", () => {
    const active = run({
      run: nextRun,
      job: "reassess",
      pr: 20,
      sha: "h9",
      end: null,
      endedAt: null,
      claimedAt: NOW - MIN,
    });
    const p = plan(ledger([active]), observed(), NOW);
    assert.equal(p.phase, "fixing");
    assert.deepEqual(fires(p), []);
  });

  it(`続けると決めて直した（fixed）後に、また落ちた → 見直しの上限（${MAX_REASSESS}）で人待ち fix-limit`, () => {
    const continued = run({ run: nextRun, job: "reassess", pr: 20, sha: "h8", end: "fixed" });
    const p = plan(ledger([continued]), observed(), NOW);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "fix-limit");
    assert.deepEqual(fires(p), []);
    assert.ok(p.actions.some((a) => a.type === "labels" && a.add.includes(LABELS.help)));
  });

  it("見直しが同じ頭で fixed（送るものが無かった）なら、同じ頭に頼み直さない", () => {
    const same = run({ run: nextRun, job: "reassess", pr: 20, sha: "h9", end: "fixed" });
    const p = plan(ledger([same]), observed(), NOW);
    assert.notEqual(p.job, "reassess");
    assert.deepEqual(fires(p), []);
  });

  it("人に渡す（blocked）→ 答え待ち。人が答えたら、同じ頭で見直しを続ける（決めて終えた回に数えない）", () => {
    const handed = run({ run: nextRun, job: "reassess", pr: 20, sha: "h9", end: "blocked" });
    const asked = plan(ledger([handed]), observed({ labels: [...WORKING, LABELS.answer] }), NOW);
    assert.equal(asked.phase, "human-wait");
    assert.equal(asked.wait, "answer");
    assert.deepEqual(fires(asked), []);

    const answered: WaitRow = {
      reason: "answer",
      since: handed.endedAt!,
      labelWrittenAt: handed.endedAt!,
      releasedAt: NOW - MIN,
      labelClearedAt: NOW - MIN,
      run: handed.run,
      sha: "h9",
      toldAt: null,
    };
    const p = plan(ledger([handed], [answered]), observed(), NOW);
    assert.equal(p.job, "reassess");
    assert.deepEqual(fires(p), [["reassess", 20, "h9"]]);
  });

  it("期限切れの見直しは、決めて終えた回に数えず、出し直す", () => {
    const expired = run({ run: nextRun, job: "reassess", pr: 20, sha: "h9", end: "expired" });
    const p = plan(ledger([expired]), observed(), NOW);
    assert.deepEqual(fires(p), [["reassess", 20, "h9"]]);
  });
});

describe("作り直した（pr-created）見直し", () => {
  const remade = run({ run: nextRun, job: "reassess", pr: 20, sha: "h9", end: "pr-created" });
  const newPull = (o: Partial<ObservedPull> = {}) =>
    pull({ number: 21, headSha: "n1", ci: { state: "pending", completedAt: null }, ...o });

  it("新しい PR を今の PR として結び、レビューを待つ", () => {
    const p = plan(ledger([remade]), observed({ pull: newPull() }), NOW);
    assert.equal(p.phase, "review-wait");
    assert.ok(
      p.actions.some((a) => a.type === "bind-pr" && a.run === remade.run && a.pr === 21),
      "見直しの回に新しい PR を結ぶ",
    );
  });

  it("新しい PR の直しは 0 から数える（落ちたら直しを起動する）", () => {
    const bound = { ...remade, madePr: 21 };
    const p = plan(ledger([bound]), observed({ pull: newPull({ ci: FAIL }) }), NOW);
    assert.equal(p.job, "fix");
    assert.deepEqual(fires(p), [["fix", 21, "n1"]]);
  });

  it("新しい PR でも直しが上限に達したら、見直しはもう済んでいるので人待ち fix-limit", () => {
    const bound = { ...remade, madePr: 21 };
    const again = Array.from({ length: MAX_FIXES }, (_, i) =>
      run({ run: nextRun + 1 + i, job: "fix", pr: 21, sha: `g${i}`, end: "fixed" }),
    );
    const p = plan(ledger([bound, ...again]), observed({ pull: newPull({ ci: FAIL }) }), NOW);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "fix-limit");
    assert.deepEqual(fires(p), []);
  });

  it("作り直した PR がまだ見えない（前の PR が閉じたまま）なら、外の番の期限まで待つ", () => {
    const closed = pull({ state: "closed", closedAt: NOW - HOUR });
    const p = plan(ledger([remade]), observed({ pull: closed }), remade.endedAt! + HOUR);
    assert.equal(p.phase, "review-wait");
    assert.equal(p.wait, null);
    assert.deepEqual(fires(p), []);
  });

  it("結んだ番号（21）と違う開いた PR（22）が見えても、結び直さず、外の番の期限まで待つ", () => {
    const bound = { ...remade, madePr: 21 };
    const other = newPull({ number: 22 });
    const p = plan(ledger([bound]), observed({ pull: other }), remade.endedAt! + HOUR);
    assert.equal(p.phase, "review-wait");
    assert.ok(!p.actions.some((a) => a.type === "bind-pr"));
  });

  it("前の回に結んだ PR（20）がまだ開いていても、見直しの回に結ばず、外の番の期限まで待つ", () => {
    const p = plan(ledger([remade]), observed(), remade.endedAt! + HOUR);
    assert.equal(p.phase, "review-wait");
    assert.ok(!p.actions.some((a) => a.type === "bind-pr"));
  });
});

describe("AI の実装の回が無い Issue の PR", () => {
  it("リファインメントの回だけなら、開いた PR は人が進めていると読み、頭の commit を覚えない", () => {
    const refined = run({ run: 1, job: "refine", end: "refined" });
    const p = plan({ ...emptyLedger(ISSUE), runs: [refined] }, observed(), NOW);
    assert.equal(p.phase, "human-driven");
    assert.ok(!p.actions.some((a) => a.type === "see-head"));
  });
});

describe("見直しの仕事の定義", () => {
  it("見直しが受ける終わり方は、直す・作り直す・止まる・失敗の 4 つ", () => {
    for (const ok of ["fixed", "pr-created", "blocked", "failed"] as const) {
      assert.ok(outcomeFits("reassess", ok), ok);
    }
    for (const no of ["refined", "refined-interactive"] as const) {
      assert.ok(!outcomeFits("reassess", no), no);
    }
  });
});
