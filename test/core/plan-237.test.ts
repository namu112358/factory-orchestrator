/**
 * 土台と衝突した AI が作った PR。
 * - 今の姿に、PR が土台と衝突しているか（`mergeable`・`mergeable_state`）を足す。計算中（null・unknown）は衝突していないものとする
 * - AI が作った PR が衝突していたら直しの回を起動する。同じ頭に 2 度頼まないは、今の直しの決まりのまま（回数の数え方は plan-1835.test.ts）
 * - 人が進めている PR では起動しない
 * - 衝突を読むのは、衝突が決め手になりうるとき（チェックが通った・CI のチェックが無い開いた PR）だけ
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type Plan,
  type PlanAction,
  type RunRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { MAX_FIXES } from "../../src/flow/core/rules.ts";
import {
  needsConflictRead,
  observe,
  readConflict,
  type Observed,
  type ObservedPull,
} from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const WORKING = [LABELS.implement, LABELS.working];
const PASS = { state: "success", completedAt: T0 + HOUR } as const;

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

/** AI の実装の回が PR 20 を作って終えた台帳（ほかの回を後ろに足せる） */
const ledger = (...more: RunRow[]): Ledger => ({
  ...emptyLedger(ISSUE),
  runs: [
    run({ run: 1, job: "implement", end: "pr-created", endedAt: T0 + 30 * MIN, madePr: 20 }),
    ...more,
  ],
  heads: [{ pr: 20, sha: "a1", firstSeenAt: T0 + 30 * MIN }],
});

const fires = (p: Plan) =>
  p.actions.filter((a): a is Extract<PlanAction, { type: "fire" }> => a.type === "fire");
const NOW = T0 + 3 * HOUR;

describe("AI が作った PR が土台と衝突した", () => {
  it("チェックが通っていても Approve 待ちにせず、直しの回を起動する（Ready も頼まない）", () => {
    const p = plan(ledger(), observed({ pull: pull({ conflict: true, draft: true }) }), NOW);
    assert.equal(p.phase, "fix-wait");
    assert.equal(p.job, "fix");
    assert.deepEqual(
      fires(p).map((f) => [f.job, f.pr, f.sha]),
      [["fix", 20, "a1"]],
    );
    assert.ok(!p.actions.some((a) => a.type === "ready"));
  });

  it("衝突で CI が起動されず check が無い（Pullfrog だけ通った）→ レビュー待ちで止めず、直しの回を起動する", () => {
    const noCi = { state: "none", completedAt: null } as const;
    const p = plan(ledger(), observed({ pull: pull({ ci: noCi, conflict: true }) }), NOW);
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(
      fires(p).map((f) => [f.job, f.pr, f.sha]),
      [["fix", 20, "a1"]],
    );
    // 衝突していない（計算中）なら、レビュー待ち
    const waiting = plan(ledger(), observed({ pull: pull({ ci: noCi }) }), NOW);
    assert.equal(waiting.phase, "review-wait");
    assert.deepEqual(fires(waiting), []);
  });

  it("関門に空きが無ければ、直しの待ちのまま起動しない", () => {
    const p = plan(ledger(), observed({ pull: pull({ conflict: true }) }), NOW, { room: false });
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(fires(p), []);
  });

  it("計算中（衝突していないものとして読んだ）なら、今までどおり Approve 待ち。起動しない", () => {
    const p = plan(ledger(), observed(), NOW);
    assert.equal(p.phase, "approve-wait");
    assert.deepEqual(fires(p), []);
  });

  it("直しを頼んだ同じ頭の commit には、2 度頼まない。直しが送って衝突が解け、チェックが通ると Approve 待ちに戻る", () => {
    const fix = run({ run: 2, job: "fix", pr: 20, sha: "a1", requestedAt: NOW, firedAt: NOW });
    // 直し中（取った後、生存の期限の内）
    const during = plan(
      ledger({ ...fix, claimedAt: NOW + MIN }),
      observed({ pull: pull({ conflict: true }) }),
      NOW + 5 * MIN,
    );
    assert.equal(during.phase, "fixing");
    assert.deepEqual(fires(during), []);
    // 直しが土台を取り込んで送った（新しい頭 b2）。CI と Pullfrog がまだ → レビュー待ち
    const done = ledger({ ...fix, claimedAt: NOW + MIN, end: "fixed", endedAt: NOW + 30 * MIN });
    const pending = plan(
      done,
      observed({ pull: pull({ headSha: "b2", ci: { state: "pending", completedAt: null } }) }),
      NOW + 31 * MIN,
    );
    assert.equal(pending.phase, "review-wait");
    // 通った（衝突も解けた）→ Approve 待ち
    const passed = plan(done, observed({ pull: pull({ headSha: "b2" }) }), NOW + HOUR);
    assert.equal(passed.phase, "approve-wait");
    assert.deepEqual(fires(passed), []);
  });

  it("直しが送らずに終えて、同じ頭で衝突したままなら、同じ頭に直しを頼み直さない。動かなければ人待ち", () => {
    const fix = run({
      run: 2,
      job: "fix",
      pr: 20,
      sha: "a1",
      requestedAt: NOW,
      firedAt: NOW,
      claimedAt: NOW + MIN,
      end: "fixed",
      endedAt: NOW + 30 * MIN,
    });
    const p = plan(ledger(fix), observed({ pull: pull({ conflict: true }) }), NOW + HOUR);
    assert.equal(p.phase, "review-wait");
    assert.deepEqual(fires(p), []);
    // 動かないまま外の番の期限が過ぎたら、Pullfrog の合否はもう通っているので、起こし直さずに人待ち（期限切れ・state:needs-help）
    const later = plan(ledger(fix), observed({ pull: pull({ conflict: true }) }), NOW + 5 * HOUR);
    assert.equal(later.phase, "human-wait");
    assert.equal(later.wait, "expired");
    assert.deepEqual(fires(later), []);
  });

  it("直しの上限（今の直しの決まりと同じ）を超え、見直しも済んでいて、変更も求められていたら、人待ち（直しの上限・state:needs-help）", () => {
    const fixes = Array.from({ length: MAX_FIXES }, (_, k) =>
      run({
        run: k + 2,
        job: "fix",
        pr: 20,
        sha: `f${k}`,
        requestedAt: T0 + HOUR + k * MIN,
        firedAt: T0 + HOUR + k * MIN,
        claimedAt: T0 + HOUR + k * MIN,
        end: "fixed",
        endedAt: T0 + HOUR + k * MIN + 1,
      }),
    );
    const reassessed = run({
      run: MAX_FIXES + 2,
      job: "reassess",
      pr: 20,
      sha: "f9",
      requestedAt: T0 + 2 * HOUR,
      firedAt: T0 + 2 * HOUR,
      claimedAt: T0 + 2 * HOUR,
      end: "fixed",
      endedAt: T0 + 2 * HOUR + 1,
    });
    const rejected = { conflict: true, changesRequestedAt: T0 + 2 * HOUR };
    const p = plan(ledger(...fixes, reassessed), observed({ pull: pull(rejected) }), NOW);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "fix-limit");
    assert.deepEqual(fires(p), []);
    assert.ok(
      p.actions.some((a) => a.type === "labels" && a.add.includes(LABELS.help)),
      "state:needs-help を写す",
    );
  });

  it("直しが Routine の失敗で終えたら、今の直しの決まりと同じに人待ち（Routine の失敗）", () => {
    const fix = run({
      run: 2,
      job: "fix",
      pr: 20,
      sha: "a1",
      requestedAt: NOW,
      firedAt: NOW,
      claimedAt: NOW + MIN,
      end: "failed",
      endedAt: NOW + 30 * MIN,
    });
    const p = plan(ledger(fix), observed({ pull: pull({ conflict: true }) }), NOW + HOUR);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "routine-failed");
    assert.deepEqual(fires(p), []);
  });
});

describe("人が進めている PR では起動しない（今のまま）", () => {
  it("AI の回が無いのに開いた PR が衝突している → 人が進めている。起動しない・人待ちにしない", () => {
    const p = plan(
      emptyLedger(ISSUE),
      observed({ labels: [LABELS.implement], pull: pull({ conflict: true }) }),
      NOW,
    );
    assert.equal(p.phase, "human-driven");
    assert.equal(p.wait, null);
    assert.deepEqual(fires(p), []);
  });

  it("next:human の付いた Issue の PR が衝突している → 人が進めている。起動しない", () => {
    const p = plan(
      ledger(),
      observed({ labels: [...WORKING, LABELS.human], pull: pull({ conflict: true }) }),
      NOW,
    );
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(fires(p), []);
  });
});

describe("衝突の読み（readConflict）", () => {
  const answer = (mergeable: boolean | null, state: string, sha = "a1") => ({
    number: 20,
    head: { sha },
    mergeable,
    mergeable_state: state,
  });

  it("mergeable が false・mergeable_state が dirty なら衝突", () => {
    assert.equal(readConflict(answer(false, "dirty"), "a1"), true);
    assert.equal(readConflict(answer(null, "dirty"), "a1"), true);
    assert.equal(readConflict(answer(false, "blocked"), "a1"), true);
  });

  it("計算中（null・unknown）は衝突していないものとする", () => {
    assert.equal(readConflict(answer(null, "unknown"), "a1"), false);
    assert.equal(readConflict(answer(false, "unknown"), "a1"), false);
    assert.equal(readConflict({ number: 20, head: { sha: "a1" } }, "a1"), false);
  });

  it("衝突していない・頭の commit が一覧と違う・形が合わないときは、衝突していない", () => {
    assert.equal(readConflict(answer(true, "clean"), "a1"), false);
    assert.equal(readConflict(answer(true, "blocked"), "a1"), false);
    assert.equal(readConflict(answer(false, "dirty", "b2"), "a1"), false);
    assert.equal(readConflict(null, "a1"), false);
  });
});

describe("衝突を読むのは、チェックが通った・CI のチェックが無い開いた PR だけ（読む回数を増やしすぎない）", () => {
  const PENDING = { state: "pending", completedAt: null } as const;
  const FAIL = { state: "failure", completedAt: T0 + HOUR } as const;
  const NONE = { state: "none", completedAt: null } as const;
  const HALT = { state: "cancelled", completedAt: T0 + HOUR } as const;

  it("needsConflictRead: 通った開いた PR と、CI のチェックが無い開いた PR だけ真", () => {
    assert.equal(needsConflictRead(pull()), true);
    assert.equal(needsConflictRead(pull({ draft: true })), true);
    // 衝突した PR では CI が起動されない（check が無い）。Pullfrog は通った・まだ・無いのどれでも読む
    assert.equal(needsConflictRead(pull({ ci: NONE })), true);
    assert.equal(needsConflictRead(pull({ ci: NONE, review: PENDING })), true);
    assert.equal(needsConflictRead(pull({ ci: NONE, review: NONE })), true);
    assert.equal(needsConflictRead(null), false);
    // CI が流れている途中・失敗が分かっている・変更を求めるレビュー・閉じた PR では読まない
    assert.equal(needsConflictRead(pull({ ci: PENDING })), false);
    assert.equal(needsConflictRead(pull({ ci: FAIL })), false);
    assert.equal(needsConflictRead(pull({ ci: HALT })), false);
    assert.equal(needsConflictRead(pull({ review: FAIL })), false);
    assert.equal(needsConflictRead(pull({ review: PENDING })), false);
    assert.equal(needsConflictRead(pull({ ci: NONE, review: FAIL })), false);
    assert.equal(needsConflictRead(pull({ ci: NONE, review: HALT })), false);
    assert.equal(needsConflictRead(pull({ ci: NONE, changesRequestedAt: T0 })), false);
    assert.equal(needsConflictRead(pull({ changesRequestedAt: T0 })), false);
    assert.equal(needsConflictRead(pull({ state: "merged", closedAt: T0 })), false);
  });

  it("observe: PR 1 つの答えを渡したときだけ衝突を入れる（渡さなければ false）", () => {
    const issue = { number: ISSUE, state: "open", labels: [] };
    const pulls = [
      {
        number: 20,
        state: "open",
        draft: false,
        merged_at: null,
        head: { ref: `claude/issue-${ISSUE}`, sha: "a1", repo: { full_name: "o/r" } },
        base: { repo: { full_name: "o/r" } },
      },
    ];
    const one = { number: 20, head: { sha: "a1" }, mergeable: false, mergeable_state: "dirty" };
    assert.equal(observe({ issue, pulls })?.pull?.conflict, false);
    assert.equal(observe({ issue, pulls, pull: one })?.pull?.conflict, true);
  });
});
