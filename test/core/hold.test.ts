// 人の番から自動の流れに戻る条件（Issue #126）。理由ごとの表（core/hold.ts）と、R1〜R7 の場面
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commentBody, isCommentRequest } from "../../src/core/dispatch.ts";
import { HOLD_RULES, type HoldExit } from "../../src/core/hold.ts";
import { HOLD_REASONS } from "../../src/core/phase.ts";
import { MAX_FIXES, OUTSIDE_DEADLINE_MS, START_DEADLINE_MS } from "../../src/core/rules.ts";
import { fireFailed, finishRun } from "../../src/core/run.ts";
import { statusAction } from "../../src/core/step.ts";
import { decide } from "../../src/core/turn.ts";
import type { HoldReason, IssueState, TurnEvent } from "../../src/core/types.ts";
import { stateOf } from "./states.ts";

const T = Date.UTC(2026, 11, 16, 1, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const A = "a".repeat(40);
const B = "b".repeat(40);
const PR = 42;

const head = (sha: string) => ({ pr: PR, sha });
const ciPassed = (sha: string, at = T + HOUR): TurnEvent => ({
  type: "ci-passed",
  head: head(sha),
  at,
});
const reviewPassed = (sha: string, at = T + HOUR): TurnEvent => ({
  type: "review-passed",
  humanCheck: false,
  head: head(sha),
  at,
});
const resume = (o: { auto?: boolean; ready?: boolean } = {}): TurnEvent => ({
  type: "resume",
  auto: o.auto ?? true,
  ready: o.ready ?? true,
  at: T + 2 * HOUR,
});
const outside = (o = {}) =>
  stateOf(7, { turn: "outside", run: 2, deadline: T + OUTSIDE_DEADLINE_MS, ...o });
/** 理由 hold の人待ち（今ある PR の直しの途中。整え・着手の合図待ちは、着手していない形） */
const holding = (hold: HoldReason, work?: "implement" | "fix"): IssueState => {
  if (hold === "signal") return stateOf(7, { hold });
  if (hold === "interactive") return stateOf(7, { phase: "human", hold, run: 1 });
  return stateOf(7, {
    phase: "human",
    hold,
    run: 2,
    work: work ?? (hold === "pr-closed" ? "implement" : "fix"),
  });
};
const run = (state: IssueState, events: TurnEvent[]) => {
  let s = state;
  const actions = [];
  for (const event of events) {
    const r = decide(s, event);
    s = r.state;
    actions.push(...r.actions);
  }
  return { state: s, actions };
};
const ready = (sha: string) => ({ type: "ready", issue: 7, pr: PR, sha });
const inProgress = statusAction(7, "status:in-progress");

/** 戻る出来事ごとの、当てる出来事の並び */
const EXIT_EVENTS: Record<HoldExit, TurnEvent[]> = {
  "checks-passed": [ciPassed(B), reviewPassed(B)],
  resume: [resume()],
  ready: [{ type: "ready", at: T + HOUR }],
  refine: [{ type: "refine", at: T + HOUR }],
  "not-passed": [{ type: "ci-failed", at: T + HOUR }],
  merged: [{ type: "merged", at: T + HOUR }],
  "pr-reopened": [{ type: "pr-reopened", at: T + HOUR }],
};

describe("人待ちの理由ごとの表（core/hold.ts）", () => {
  it("理由の一覧と表の行が、ちょうど同じ", () => {
    assert.deepEqual(Object.keys(HOLD_RULES).toSorted(), [...HOLD_REASONS].toSorted());
  });

  for (const hold of HOLD_REASONS) {
    const rule = HOLD_RULES[hold];
    it(`${hold}: 戻る出来事が 1 つ以上あり、どれも本当に人待ちを出る（${rule.exits.join("・")}）`, () => {
      assert.ok(rule.exits.length >= 1);
      // 前の仕事が実装（PR の無い・最初の PR の途中）でも直しでも、戻る出来事で人待ちを出る
      for (const work of ["implement", "fix"] as const) {
        for (const exit of rule.exits) {
          const r = run(holding(hold, work), EXIT_EVENTS[exit]);
          assert.notEqual(r.state.phase, "human", `${hold}（${work}）→ ${exit}`);
        }
      }
    });
  }

  it("係が出した人待ちだけが、チェックが両方通ったときに戻る（人が止めた人待ちは戻らない）", () => {
    for (const hold of HOLD_REASONS) {
      const back = run(holding(hold), EXIT_EVENTS["checks-passed"]).state.phase !== "human";
      assert.equal(back, HOLD_RULES[hold].exits.includes("checks-passed"), hold);
      if (back) assert.equal(HOLD_RULES[hold].by, "system", hold);
    }
  });
});

describe("R1: チェックの取り消し・承認待ちで出た後、人が流し直して両方が通った", () => {
  it("Approve 待ちで同じ commit の CI を流し直して取り消されても、通った commit を覚えたまま。流し直して通ったら戻る", () => {
    const approval = run(outside(), [ciPassed(A), reviewPassed(A)]).state;
    const halted = decide(approval, { type: "check-halted", at: T + 2 * HOUR });
    assert.equal(halted.state.phase === "human" && halted.state.hold, "halted");
    assert.deepEqual([halted.state.ciSha, halted.state.reviewSha, halted.state.pr], [A, A, PR]);
    // Pullfrog は同じ commit を見直さないので、CI だけが通り直す
    const back = decide(halted.state, ciPassed(A, T + 3 * HOUR));
    assert.equal(back.state.phase, "approval");
    assert.deepEqual(back.actions, [inProgress, ready(A)]);
  });

  it("片方だけ通った commit を覚えたまま人待ちにし、もう片方が同じ commit で通ったら Approve 待ちに戻す", () => {
    const reviewed = decide(outside(), reviewPassed(A, T)).state;
    const halted = decide(reviewed, { type: "check-halted", at: T + MIN });
    assert.equal(halted.state.phase === "human" && halted.state.hold, "halted");
    assert.equal(halted.state.reviewSha, A, "Pullfrog の合否は覚えたまま");
    const back = decide(halted.state, ciPassed(A));
    assert.equal(back.state.phase, "approval");
    assert.equal(back.state.deadline, null);
    assert.deepEqual(back.actions, [inProgress, ready(A)]);
  });

  it("人が needs:answer を足した後は、通っても戻さない（人の理由に替わる）", () => {
    const halted = decide(outside(), { type: "check-halted", at: T }).state;
    const asked = decide(halted, { type: "blocked", at: T + MIN }).state;
    assert.equal(asked.phase === "human" && asked.hold, "answer");
    const r = run(asked, [ciPassed(B), reviewPassed(B)]);
    assert.equal(r.state.turn, "human");
    assert.deepEqual(r.actions, []);
  });
});

describe("R2: 直しの上限・起動の失敗・Routine の失敗で出た後、人が手で直して両方が通った", () => {
  const cases: [string, IssueState][] = [
    ["直しの上限", decide(outside({ fixes: MAX_FIXES }), { type: "ci-failed", at: T }).state],
    [
      "起動の失敗",
      fireFailed(stateOf(7, { phase: "starting", run: 3, work: "fix", deadline: T }), 3, "fix")
        .state,
    ],
    [
      "Routine の失敗",
      finishRun(stateOf(7, { phase: "working", run: 3, work: "fix", deadline: T }), 3, "failed", T)
        .state,
    ],
  ];
  for (const [name, human] of cases) {
    it(`${name}: 頭の commit で両方が通ったら、係が Approve 待ちに戻す`, () => {
      assert.equal(human.turn, "human", name);
      const r = run(human, [ciPassed(B), reviewPassed(B)]);
      assert.equal(r.state.phase, "approval", name);
      assert.deepEqual(r.actions, [inProgress, ready(B)], name);
    });
  }

  it("違う commit で通っただけでは戻らず、通った後の失敗で覚えた commit を消す", () => {
    const human = cases[0][1];
    const mixed = run(human, [ciPassed(A), reviewPassed(B)]);
    assert.equal(mixed.state.turn, "human");
    const failed = decide(mixed.state, { type: "ci-failed", at: T + 2 * HOUR }).state;
    assert.deepEqual([failed.ciSha, failed.reviewSha, failed.turn], [null, null, "human"]);
  });
});

describe("R3: PR が通っているのに、人が needs:help を外した", () => {
  it("人が止めている間に両方が通っていたら、直しを起動せずに Approve 待ちに戻す", () => {
    const asked = decide(outside(), { type: "blocked", at: T }).state;
    const passed = run(asked, [ciPassed(B), reviewPassed(B)]);
    assert.equal(passed.state.turn, "human", "人の理由の間は戻らない");
    assert.deepEqual(passed.actions, []);
    const r = decide(passed.state, resume());
    assert.equal(r.state.phase, "approval");
    assert.deepEqual(r.actions, [inProgress, ready(B)]);
    assert.ok(!r.actions.some((a) => a.type === "fire"), "直しの回を起動しない");
  });

  it("Ready の書き込みの失敗で出た人待ちは、通った commit と PR を覚えたまま。外したら直しを起動せずに Ready を頼み直す", () => {
    const approval = run(outside(), [ciPassed(A), reviewPassed(A)]).state;
    assert.equal(approval.phase, "approval");
    const failed = decide(approval, { type: "ready-failed", sha: A, at: T + 2 * HOUR });
    assert.equal(failed.state.phase === "human" && failed.state.hold, "ready-failed");
    assert.deepEqual([failed.state.ciSha, failed.state.reviewSha, failed.state.pr], [A, A, PR]);
    const r = decide(failed.state, resume());
    assert.equal(r.state.phase, "approval");
    assert.deepEqual(r.actions, [inProgress, ready(A)]);
    assert.ok(!r.actions.some((a) => a.type === "fire"), "直しの回を起動しない");
    const rerun = decide(failed.state, ciPassed(A, T + 3 * HOUR));
    assert.equal(rerun.state.phase, "approval", "同じ commit で流し直して通っても戻る");
    assert.deepEqual(rerun.actions, [inProgress, ready(A)]);
  });

  it("覚えた通った commit が PR の今の頭と違えば（人が後から push した）、レビュー待ちにして新しい頭のチェックを待つ", () => {
    const asked = decide(outside(), { type: "blocked", at: T }).state;
    const passed = run(asked, [ciPassed(A), reviewPassed(A)]).state;
    const stale = decide(passed, { ...resume(), head: B } as TurnEvent);
    assert.equal(stale.state.phase, "reviewing");
    assert.equal(stale.state.deadline, T + 2 * HOUR + OUTSIDE_DEADLINE_MS);
    assert.deepEqual(
      [stale.state.ciSha, stale.state.reviewSha, stale.state.pr],
      [null, null, null],
    );
    assert.deepEqual(stale.actions, [inProgress], "Ready も直しも頼まない");
    const same = decide(passed, { ...resume(), head: A } as TurnEvent);
    assert.equal(same.state.phase, "approval", "今の頭と同じなら Approve 待ち");
    assert.deepEqual(same.actions, [inProgress, ready(A)]);
  });

  it("人待ちの間に新しい commit が積まれたら、古い commit の通った印を消す（外しても直しの待ち）", () => {
    const asked = decide(outside(), { type: "blocked", at: T }).state;
    const passed = run(asked, [ciPassed(A), reviewPassed(A)]).state;
    const pushed = decide(passed, { type: "pr-pushed", head: head(B), at: T + 2 * HOUR });
    assert.deepEqual(
      [pushed.state.ciSha, pushed.state.reviewSha, pushed.state.turn],
      [null, null, "human"],
    );
    assert.equal(decide(pushed.state, resume()).state.phase, "waiting");
    assert.equal(
      decide(passed, { type: "pr-pushed", head: head(A), at: T + 2 * HOUR }).accepted,
      false,
      "同じ頭なら何もしない",
    );
  });

  it("Approve 待ちの間に新しい頭の commit が来たら、通った印を消してレビュー待ちに戻る", () => {
    const approval = run(outside(), [ciPassed(A), reviewPassed(A)]).state;
    const pushed = decide(approval, { type: "pr-pushed", head: head(B), at: T + 2 * HOUR });
    assert.equal(pushed.state.phase, "reviewing");
    assert.equal(pushed.state.deadline, T + 2 * HOUR + OUTSIDE_DEADLINE_MS);
    assert.deepEqual([pushed.state.ciSha, pushed.state.reviewSha], [null, null]);
    assert.deepEqual(pushed.actions, []);
    const again = run(pushed.state, [ciPassed(B), reviewPassed(B)]);
    assert.equal(again.state.phase, "approval", "新しい頭で両方が通れば Approve 待ちに戻る");
    assert.deepEqual(again.actions, [ready(B)]);
    assert.equal(
      decide(approval, { type: "pr-pushed", head: head(A), at: T + 2 * HOUR }).accepted,
      false,
      "Ready にした出来事（頭は同じ）では動かない",
    );
  });

  it("通っていなければ、今までどおり直しの待ちに戻す（status:ready を写す）", () => {
    const asked = decide(outside(), { type: "blocked", at: T }).state;
    const r = decide(asked, resume());
    assert.equal(r.state.phase, "waiting");
    assert.equal(r.state.work, "fix");
    assert.deepEqual(r.actions, [statusAction(7, "status:ready")]);
  });

  it("PR が無い（実装の途中）なら、実装の待ちに戻す", () => {
    const failed = finishRun(stateOf(7, { phase: "working", run: 1, deadline: T }), 1, "failed", T);
    const r = decide(failed.state, resume());
    assert.deepEqual([r.state.phase, r.state.work], ["waiting", "implement"]);
  });
});

describe("R4: 人が確かめる PR（Pullfrog の判定）", () => {
  it("最初の実装の PR が人の確かめになっても、仕事は直し（人が外しても 2 つめの PR を作らない）", () => {
    const first = outside({ work: "implement" });
    const s = decide(first, { type: "review-passed", humanCheck: true, at: T }).state;
    assert.equal(s.work, "fix");
    const held = decide(s, { type: "hold", at: T + MIN }).state;
    const resumed = decide(held, resume());
    assert.deepEqual([resumed.state.phase, resumed.state.work], ["waiting", "fix"]);
    const unready = decide(s, { type: "unready", at: T + MIN }).state;
    const again = decide(unready, { type: "ready", at: T + 2 * MIN });
    assert.deepEqual([again.state.phase, again.state.work], ["waiting", "fix"]);
  });

  const checking = () =>
    decide(outside(), { type: "review-passed", humanCheck: true, at: T }).state;

  it("人待ち（理由 human-check）に入る", () => {
    const s = checking();
    assert.equal(s.phase === "human" && s.hold, "human-check");
  });

  for (const type of ["ci-failed", "review-changes"] as const) {
    it(`${type}: Approve 待ちと同じに、直しの回を起動する`, () => {
      const r = decide(checking(), { type, at: T + HOUR });
      assert.equal(r.state.phase, "starting");
      assert.equal(r.state.work, "fix");
      assert.equal(r.state.run, 3);
      assert.equal(r.state.deadline, T + HOUR + START_DEADLINE_MS);
      assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 3, job: "fix" }]);
    });
  }

  it("直しの上限に達していれば、直しの上限の人待ちにする（needs:help を写す）", () => {
    const s = { ...checking(), fixes: MAX_FIXES };
    const r = decide(s, { type: "ci-failed", at: T + HOUR });
    assert.equal(r.state.phase === "human" && r.state.hold, "fix-limit");
    assert.deepEqual(r.actions, [statusAction(7, "needs:help")]);
  });

  it("マージで終わる", () => {
    assert.equal(decide(checking(), { type: "merged", at: T + HOUR }).state.phase, "done");
  });
});

describe("R5: 閉じた PR を人が開き直した", () => {
  it("PR が閉じて人待ちになった Issue は、外の番に戻り、レビューと CI を待ち直す", () => {
    const closed = decide(outside({ ciSha: A }), { type: "pr-closed", at: T }).state;
    assert.equal(closed.phase === "human" && closed.hold, "pr-closed");
    const r = decide(closed, { type: "pr-reopened", at: T + HOUR });
    assert.equal(r.state.phase, "reviewing");
    assert.equal(r.state.work, "fix");
    assert.equal(r.state.deadline, T + HOUR + OUTSIDE_DEADLINE_MS);
    assert.equal(r.state.ciSha, null, "通った commit は待ち直す");
    assert.deepEqual(r.actions, [inProgress]);
  });

  it("待ちの番・ほかの人待ちで仕事を implement に替えていたら、fix に戻す（2 つめの PR を作らない）", () => {
    for (const s of [
      stateOf(7, { turn: "waiting", run: 2, work: "fix", waitingSince: T }),
      stateOf(7, { phase: "human", hold: "held", run: 2, work: "fix" }),
    ]) {
      const closed = decide(s, { type: "pr-closed", at: T }).state;
      assert.equal(closed.work, "implement");
      const r = decide(closed, { type: "pr-reopened", at: T + HOUR });
      assert.deepEqual([r.state.phase, r.state.work], [s.phase, "fix"]);
    }
  });

  it("外の番・AI の番では何もしない", () => {
    assert.equal(decide(outside(), { type: "pr-reopened", at: T }).accepted, false);
  });
});

describe("R6: 閉じた Issue を人が開き直した", () => {
  const done = () => decide(outside({ fixes: 2, ciSha: A }), { type: "closed", at: T }).state;
  const reopened = (go: boolean, refine: boolean): TurnEvent => ({
    type: "reopened",
    go,
    refine,
    at: T + HOUR,
  });

  it("着手の合図がそろっていれば、実装の待ち（直しの回数と通った commit は消す）", () => {
    const r = decide(done(), reopened(true, false));
    assert.equal(r.state.phase, "waiting");
    assert.deepEqual(
      [r.state.work, r.state.waitingSince, r.state.fixes, r.state.ciSha],
      ["implement", T + HOUR, 0, null],
    );
  });

  it("refine があれば整えの待ち、どちらも無ければ着手の合図待ちの人待ち", () => {
    const refine = decide(done(), reopened(false, true)).state;
    assert.deepEqual([refine.phase, refine.work], ["waiting", "refine"]);
    const signal = decide(done(), reopened(false, false)).state;
    assert.equal(signal.phase === "human" && signal.hold, "signal");
    assert.equal(decide(signal, { type: "ready", at: T + 2 * HOUR }).state.phase, "waiting");
  });

  it("終わりの番でなければ何もしない。ほかの出来事では終わりの番を出ない", () => {
    assert.equal(decide(outside(), reopened(true, false)).accepted, false);
    assert.equal(decide(done(), { type: "ready", at: T + HOUR }).accepted, false);
  });
});

describe("R7: 人が needs:* を外しても戻らない", () => {
  it("implement:auto が無い: 戻らず、理由を Issue にコメントで 1 回書く（合図待ちに替える）", () => {
    const held = stateOf(7, { phase: "human", hold: "held", run: 2, work: "fix" });
    const r = decide(held, resume({ auto: false }));
    assert.equal(r.state.phase === "human" && r.state.hold, "signal");
    assert.deepEqual(r.actions, [{ type: "comment", issue: 7, note: "no-auto" }]);
    assert.equal(decide(r.state, resume({ auto: false })).accepted, false, "2 回めは書かない");
    const back = decide(r.state, { type: "ready", at: T + 3 * HOUR });
    assert.equal(back.state.phase, "waiting", "合図をそろえれば戻る");
  });

  it("まだ着手していない Issue で、着手の合図がそろっていない: 理由を書く", () => {
    const held = decide(stateOf(7), { type: "hold", at: T }).state;
    assert.equal(held.phase === "human" && held.hold, "held");
    for (const o of [{ ready: false }, { auto: false }]) {
      const r = decide(held, resume(o));
      assert.equal(r.state.turn, "human");
      assert.deepEqual(r.actions, [{ type: "comment", issue: 7, note: "no-signal" }]);
    }
  });

  it("コメントの頼みの形と本文（ラベルの名前を示す。人の名前は入れない）", () => {
    assert.ok(isCommentRequest({ kind: "comment", issue: 7, note: "no-auto" }));
    assert.ok(!isCommentRequest({ kind: "comment", issue: 7, note: "other" }));
    assert.ok(!isCommentRequest({ kind: "comment", issue: 0, note: "no-auto" }));
    assert.match(commentBody("no-auto"), /implement:auto/);
    assert.match(commentBody("no-signal"), /status:ready/);
  });
});
