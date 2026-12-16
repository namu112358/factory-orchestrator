/**
 * 整える仕事（refine）の決まり（Issue #50）。
 * refine:auto で整えの待ちに入る → 関門 → 整えの回 → refined で実装の待ちへ、と、その途中の場面を確かめる。
 * 今までの流れ（status:ready から始まる実装）は、ほかのテストのファイルが確かめる。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { expire } from "../../src/core/deadline.ts";
import { isFireRequest } from "../../src/core/dispatch.ts";
import { admit, startWork } from "../../src/core/gate.ts";
import { toTurnEvent } from "../../src/core/github.ts";
import { reconcile, type GithubView } from "../../src/core/reconcile.ts";
import {
  AI_DEADLINE_MS,
  FIX_DEADLINE_MS,
  REFINE_LABEL,
  START_DEADLINE_MS,
  WIP_LIMIT,
} from "../../src/core/rules.ts";
import {
  awaitingFire,
  claimRun,
  DONE_OUTCOMES,
  finishRun,
  fireStarted,
  holdForFire,
  jobOf,
  labelFits,
  outcomeFits,
  parseDoneInput,
  postponeStart,
} from "../../src/core/run.ts";
import { statusAction } from "../../src/core/step.ts";
import { decide, initialState } from "../../src/core/turn.ts";
import type { IssueState, Job } from "../../src/core/types.ts";
import { restate, stateOf, view, type StateInput } from "./states.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;

const state = (o: StateInput = {}): IssueState => stateOf(7, o);
/** 整えの待ち */
const refineWaiting = (o: StateInput = {}) =>
  state({ turn: "waiting", work: "refine", waitingSince: T, ...o });
/** 関門を通った直後の整えの回（回 1・まだ取られていない） */
const refineStarting = (o: StateInput = {}) =>
  state({ turn: "ai", work: "refine", run: 1, deadline: T + START_DEADLINE_MS, ...o });
/** 整えの回を取った後 */
const refining = (o: StateInput = {}) =>
  refineStarting({ claimed: true, deadline: T + AI_DEADLINE_MS, ...o });

describe("台帳の次の仕事", () => {
  it("まだ番を持たない Issue の次の仕事は実装（前からある行と同じ）", () => {
    assert.equal(initialState(7).work, "implement");
  });

  it("AI の番の仕事は、台帳の次の仕事。外の番はレビューの起こし直しのまま", () => {
    assert.equal(jobOf(refineStarting()), "refine");
    assert.equal(jobOf(state({ turn: "ai", run: 1 })), "implement");
    assert.equal(jobOf(state({ turn: "outside", run: 1 })), "rereview");
    assert.equal(jobOf(refineWaiting()), null, "待ちの番には仕事が無い");
  });
});

describe("refine:auto（整えの待ちに入る）", () => {
  it("人の番に refine:auto: 整えの待ちになり、待ち始めの時刻を覚える。写すものは無い", () => {
    const r = decide(initialState(7), { type: "refine", at: T });
    assert.equal(r.accepted, true);
    assert.deepEqual(
      r.state,
      restate(initialState(7), {
        turn: "waiting",
        work: "refine",
        waitingSince: T,
      }),
    );
    assert.deepEqual(r.actions, []);
  });

  it("整えが確認事項で止まった後（人の番）に付け直すと、もう一度整えの待ちになる", () => {
    const blocked = state({ turn: "human", work: "refine", run: 1 });
    const r = decide(blocked, { type: "refine", at: T });
    assert.equal(r.accepted, true);
    assert.equal(r.state.turn, "waiting");
    assert.equal(r.state.work, "refine");
  });

  it("status:ready が先に付いている（実装の待ち・AI の番・外の番）・直し待ちでは、何もしない", () => {
    for (const s of [
      state({ turn: "waiting", waitingSince: T }),
      state({ turn: "ai", run: 1 }),
      state({ turn: "outside", run: 1 }),
      state({ turn: "human", run: 1, deadline: T + FIX_DEADLINE_MS }),
      state({ turn: "done" }),
    ]) {
      const r = decide(s, { type: "refine", at: T });
      assert.equal(r.accepted, false, s.turn);
      assert.deepEqual(r.state, s);
    }
  });

  it("同じ refine:auto を 2 回受けても、2 回めは何もしない", () => {
    const first = decide(initialState(7), { type: "refine", at: T });
    const second = decide(first.state, { type: "refine", at: T + MIN });
    assert.equal(second.accepted, false);
  });
});

describe("関門（整えも実装も、同じ枠を分け合う）", () => {
  it("整えの待ちが関門を通ると、回を上げて整えの仕事で起動を頼む", () => {
    const r = startWork(refineWaiting(), T);
    assert.equal(r.state.turn, "ai");
    assert.equal(r.state.work, "refine");
    assert.equal(r.state.run, 1);
    assert.equal(r.state.deadline, T + START_DEADLINE_MS, "着手までの期限は実装と同じ");
    assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 1, job: "refine" }]);
  });

  it("整えの回は枠を使う。枠が埋まっていれば、整えの待ちも実装の待ちも通さない", () => {
    const busy = Array.from({ length: WIP_LIMIT }, (_, i) =>
      state({ issue: 10 + i, turn: "ai", work: i === 0 ? "refine" : "implement", run: 1 }),
    );
    const r = admit(
      [...busy, refineWaiting({ issue: 20 }), state({ issue: 21, turn: "waiting" })],
      T,
    );
    assert.deepEqual(r.actions, []);
  });

  it("待ち始めた順に通す（整えと実装を分けない）", () => {
    const r = admit(
      [
        state({ issue: 1, turn: "ai", run: 1 }),
        state({ issue: 2, turn: "ai", run: 1 }),
        state({ issue: 3, turn: "waiting", waitingSince: T + MIN }),
        refineWaiting({ issue: 4, waitingSince: T }),
      ],
      T + 2 * MIN,
    );
    assert.deepEqual(r.actions, [{ type: "fire", issue: 4, run: 1, job: "refine" }]);
  });
});

describe("整えの回を取る", () => {
  it("回が今のものなら取れる。期限は実装と同じ長さにし、status:in-progress を写す", () => {
    const r = claimRun(refineStarting(), 1, T + MIN);
    assert.equal(r.accepted, true);
    assert.equal(view(r.state).claimed, true);
    assert.equal(r.state.deadline, T + MIN + AI_DEADLINE_MS);
    assert.deepEqual(r.actions, [statusAction(7, "status:in-progress")]);
  });

  it("古い回・取った後の 2 回めは取れない", () => {
    assert.equal(claimRun(refineStarting({ run: 2 }), 1, T).accepted, false);
    assert.equal(claimRun(refining(), 1, T).accepted, false);
  });
});

describe("/done refined（整え終えた）", () => {
  it("実装の待ちにし（待ち始めは今）、status:ready と implement:auto を写す", () => {
    const r = finishRun(refining(), 1, "refined", T + 30 * MIN);
    assert.equal(r.accepted, true);
    assert.deepEqual(
      r.state,
      restate(refining(), {
        turn: "waiting",
        work: "implement",
        claimed: false,
        deadline: null,
        waitingSince: T + 30 * MIN,
      }),
    );
    assert.deepEqual(r.actions, [statusAction(7, "status:ready", ["implement:auto"])]);
  });

  it("その後の関門で、回を上げて実装の仕事で起動を頼む（後は今までの流れ）", () => {
    const waiting = finishRun(refining(), 1, "refined", T + 30 * MIN).state;
    const r = startWork(waiting, T + 31 * MIN);
    assert.equal(r.state.run, 2);
    assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "implement" }]);
    assert.equal(jobOf(r.state), "implement");
  });

  it("写した status:ready の Webhook が戻ってきても、実装の待ち・実装の AI の番は動かない", () => {
    const waiting = finishRun(refining(), 1, "refined", T + 30 * MIN).state;
    assert.equal(decide(waiting, { type: "ready", at: T + 31 * MIN }).accepted, false);
    const started = startWork(waiting, T + 31 * MIN).state;
    assert.equal(decide(started, { type: "ready", at: T + 32 * MIN }).accepted, false);
  });

  it("古い回の refined は受け流す（期限切れで出し直した後に、前の回が終わりを知らせた）", () => {
    const reissued = refineStarting({ run: 2 });
    const r = finishRun(reissued, 1, "refined", T);
    assert.equal(r.accepted, false);
    assert.deepEqual(r.state, reissued);
  });

  it("実装の回・待ちの番・人の番の refined は何もしない", () => {
    for (const s of [
      state({ turn: "ai", run: 1, claimed: true }),
      refineWaiting({ run: 1 }),
      state({ turn: "human", work: "refine", run: 1 }),
    ]) {
      assert.equal(finishRun(s, 1, "refined", T).accepted, false, `${s.turn}:${s.work}`);
    }
  });

  it("refined は /done の本文として受ける", () => {
    assert.ok(DONE_OUTCOMES.includes("refined"));
    assert.deepEqual(parseDoneInput({ issue: 7, run: 1, outcome: "refined" }), {
      issue: 7,
      run: 1,
      outcome: "refined",
    });
  });
});

describe("/done blocked・failed（整えの回）", () => {
  it("blocked: 人の番にし、status:blocked-question を写す（次の仕事は整えのまま）", () => {
    const r = finishRun(refining(), 1, "blocked", T);
    assert.equal(r.accepted, true);
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.work, "refine");
    assert.deepEqual(r.actions, [statusAction(7, "needs:answer")]);
  });

  it("failed: 人の番にし、status:needs-human を写す", () => {
    const r = finishRun(refining(), 1, "failed", T);
    assert.equal(r.state.turn, "human");
    assert.deepEqual(r.actions, [statusAction(7, "needs:help")]);
  });

  it("整えの回の pr-created は番を動かさない（整えは PR を作らない）", () => {
    assert.equal(finishRun(refining(), 1, "pr-created", T).accepted, false);
  });
});

describe("仕事と終わり方", () => {
  it("整えは refined・refined-interactive・blocked・failed、実装とレビューの起こし直しは pr-created・blocked・failed", () => {
    const table: [Job, string[]][] = [
      ["refine", ["refined", "refined-interactive", "blocked", "failed"]],
      ["implement", ["pr-created", "blocked", "failed"]],
      ["rereview", ["pr-created", "blocked", "failed"]],
    ];
    for (const [job, fits] of table) {
      for (const outcome of DONE_OUTCOMES) {
        assert.equal(outcomeFits(job, outcome), fits.includes(outcome), `${job}:${outcome}`);
      }
    }
  });
});

describe("期限切れ（整えの回）", () => {
  it("着手しない期限切れ: 回を上げて、整えの仕事で出し直す", () => {
    const r = expire(refineStarting(), T + START_DEADLINE_MS);
    assert.equal(r.accepted, true);
    assert.equal(r.state.run, 2);
    assert.equal(r.state.expired, 1);
    assert.equal(r.state.work, "refine");
    assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "refine" }]);
  });

  it("着手した後に黙った期限切れ: 整えの仕事で出し直す", () => {
    const r = expire(refining(), T + AI_DEADLINE_MS);
    assert.equal(r.state.stalled, 1);
    assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "refine" }]);
  });

  it("2 回続けば人の番にして status:needs-human を写す（実装と同じ）", () => {
    const once = expire(refineStarting(), T + START_DEADLINE_MS).state;
    const r = expire(once, (once.deadline ?? 0) + 1);
    assert.equal(r.state.turn, "human");
    assert.deepEqual(r.actions, [statusAction(7, "needs:help")]);
  });

  it("出し直した後に古い回の起動・取る・終わりが来ても、受け流す", () => {
    const reissued = expire(refineStarting(), T + START_DEADLINE_MS).state;
    assert.equal(awaitingFire(reissued, 1, "refine"), false, "古い回の起動はしない");
    assert.equal(awaitingFire(reissued, 2, "refine"), true);
    assert.equal(awaitingFire(reissued, 2, "implement"), false, "仕事が違う起動もしない");
    assert.equal(claimRun(reissued, 1, T + 20 * MIN).accepted, false);
    assert.equal(finishRun(reissued, 1, "refined", T + 20 * MIN).accepted, false);
  });
});

describe("起動の遅れ（整えの回は実装と同じに扱う）", () => {
  it("起動できた時刻から着手の期限を数え直す", () => {
    const r = fireStarted(refineStarting(), 1, "refine", T + 5 * MIN);
    assert.equal(r.state.deadline, T + 5 * MIN + START_DEADLINE_MS);
  });

  it("起動を遅らせた分、着手の期限を延ばす・待つ間は期限切れに数えない", () => {
    const later = T + 30 * MIN;
    assert.equal(
      postponeStart(refineStarting(), 1, "refine", later).state.deadline,
      later + START_DEADLINE_MS,
    );
    const held = holdForFire(
      refineStarting(),
      "refine",
      { notBefore: later, since: T },
      T + 20 * MIN,
    );
    assert.equal(held.state.deadline, later + START_DEADLINE_MS);
  });

  it("整えの起動の依頼はキューの中身の形として受ける", () => {
    assert.equal(isFireRequest({ issue: 7, run: 1, job: "refine" }), true);
    assert.equal(
      isFireRequest({ issue: 7, run: 1, job: "deploy" }),
      false,
      "知らない仕事は受けない",
    );
  });
});

describe("整えの途中で status:ready が付いた（整えを飛ばす）", () => {
  it("整えの待ち: 待ちの番のまま、仕事だけを実装に替える（並びの順を保つ）", () => {
    const r = decide(refineWaiting(), { type: "ready", at: T + 5 * MIN });
    assert.equal(r.accepted, true);
    assert.deepEqual(r.state, refineWaiting({ work: "implement" }));
    assert.deepEqual(r.actions, []);
  });

  it("整えの回が起動を待っている（まだ取られていない）: その回をやめて、実装の待ちに戻す", () => {
    const r = decide(refineStarting(), { type: "ready", at: T + 5 * MIN });
    assert.equal(r.accepted, true);
    assert.equal(r.state.turn, "waiting");
    assert.equal(r.state.work, "implement");
    assert.equal(r.state.deadline, null);
    assert.equal(r.state.waitingSince, T + 5 * MIN);
    assert.equal(awaitingFire(r.state, 1, "refine"), false, "前の整えの起動はしない");
    const next = startWork(r.state, T + 6 * MIN);
    assert.deepEqual(next.actions, [{ type: "fire", issue: 7, run: 2, job: "implement" }]);
  });

  it("整えの回を取った後: 何もしない（整えを最後まで進め、終わり方に従う）", () => {
    assert.equal(decide(refining(), { type: "ready", at: T + 5 * MIN }).accepted, false);
  });

  it("整えが確認事項で止まった後（人の番）: 実装の待ちにする", () => {
    const r = decide(state({ turn: "human", work: "refine", run: 1 }), { type: "ready", at: T });
    assert.equal(r.state.turn, "waiting");
    assert.equal(r.state.work, "implement");
  });

  it("status:ready を外しても、整えの待ち・整えの回は動かない（止めるのは refine:auto を外したとき）", () => {
    for (const s of [refineWaiting(), refineStarting(), refining()]) {
      assert.equal(decide(s, { type: "unready", at: T }).accepted, false);
    }
  });
});

describe("refine:auto が外れた", () => {
  it("整えの待ち: 人の番に戻す", () => {
    const r = decide(refineWaiting(), { type: "unrefine", at: T + MIN });
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.waitingSince, null);
    assert.deepEqual(r.actions, []);
  });

  it("整えの回が起動を待っている: 人の番に戻す（前の整えの起動はしない）", () => {
    const r = decide(refineStarting(), { type: "unrefine", at: T + MIN });
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.deadline, null);
    assert.equal(awaitingFire(r.state, 1, "refine"), false);
  });

  it("整えの回を取った後・実装の仕事: 何もしない", () => {
    for (const s of [
      refining(),
      state({ turn: "waiting", waitingSince: T }),
      state({ turn: "ai", run: 1 }),
    ]) {
      assert.equal(decide(s, { type: "unrefine", at: T }).accepted, false, `${s.turn}:${s.work}`);
    }
  });
});

describe("整えの間の PR・レビュー", () => {
  it("整えの AI の番は、PR やレビューの出来事で動かない", () => {
    for (const type of ["pr-opened", "pr-ready", "review-changes"] as const) {
      assert.equal(decide(refining(), { type, at: T }).accepted, false, type);
    }
  });
});

describe("ラベルの写しが今の番に合うか（status:ready）", () => {
  it("実装の待ちと、まだ取られていない実装の AI の番にだけ合う", () => {
    assert.equal(labelFits(state({ turn: "waiting" }), "status:ready"), true);
    assert.equal(labelFits(state({ turn: "ai", run: 2 }), "status:ready"), true);
    assert.equal(labelFits(state({ turn: "ai", run: 2, claimed: true }), "status:ready"), false);
    assert.equal(labelFits(refineWaiting(), "status:ready"), false);
    assert.equal(labelFits(state({ turn: "human" }), "status:ready"), false);
  });
});

describe("GitHub の出来事の読み方（refine:auto）", () => {
  const issues = (action: string, o: Record<string, unknown> = {}) => ({
    action,
    issue: { number: 7, labels: [] as { name: string }[], ...o },
  });

  it("refine:auto を付けた → refine、外した → unrefine", () => {
    const label = { name: REFINE_LABEL };
    assert.deepEqual(toTurnEvent("issues", { ...issues("labeled"), label }, T), {
      issue: 7,
      event: { type: "refine", at: T },
    });
    assert.deepEqual(toTurnEvent("issues", { ...issues("unlabeled"), label }, T), {
      issue: 7,
      event: { type: "unrefine", at: T },
    });
  });

  it("refine:auto を付けて Issue を開いた → refine。付けずに開いた → 無し", () => {
    const opened = issues("opened", { labels: [{ name: "type:feature" }, { name: REFINE_LABEL }] });
    assert.deepEqual(toTurnEvent("issues", opened, T), {
      issue: 7,
      event: { type: "refine", at: T },
    });
    assert.equal(toTurnEvent("issues", issues("opened"), T), null);
  });

  it("PR の出来事のラベルは読まない", () => {
    const pr = { action: "labeled", label: { name: REFINE_LABEL }, pull_request: { number: 9 } };
    assert.equal(toTurnEvent("pull_request", pr, T), null);
  });
});

describe("突き合わせ（refine:auto）", () => {
  const view = (labels: string[]): GithubView => ({
    issues: [{ issue: 7, labels }],
    closed: [],
    prs: [],
  });
  const reasons = (states: IssueState[], labels: string[], ownReady = new Map()) =>
    reconcile(states, view(labels), T, new Map(), ownReady).map((f) => [f.kind, f.reason, f.to]);

  it("まだ着手していない人の番に refine:auto → refine で整えの待ちへ（Webhook を落とした）", () => {
    assert.deepEqual(reasons([], [REFINE_LABEL]), [["fix", "refine", "waiting"]]);
    assert.deepEqual(reasons([state()], [REFINE_LABEL]), [["fix", "refine", "waiting"]]);
  });

  it("着手したことのある人の番・確認事項がある・status:ready もあるときは、refine で直さない", () => {
    assert.deepEqual(reasons([state({ run: 1 })], [REFINE_LABEL]), []);
    assert.deepEqual(reasons([state()], [REFINE_LABEL, "needs:answer"]), []);
    assert.deepEqual(reasons([state()], [REFINE_LABEL, "status:ready", "implement:auto"]), [
      ["fix", "ready", "waiting"],
    ]);
  });

  it("整えの待ちで refine:auto がある → 食い違い無し。無い → unrefine。status:ready がある → ready", () => {
    assert.deepEqual(reasons([refineWaiting()], [REFINE_LABEL]), []);
    assert.deepEqual(reasons([refineWaiting()], []), [["fix", "unrefine", "human"]]);
    assert.deepEqual(reasons([refineWaiting()], [REFINE_LABEL, "status:ready", "implement:auto"]), [
      ["fix", "ready", "waiting"],
    ]);
  });

  it("整え終えた実装の待ちで、指揮の status:ready をまだ書いていない → 記録だけ。書いた後に無ければ unready", () => {
    const waiting = state({ turn: "waiting", run: 1, waitingSince: T - MIN });
    assert.deepEqual(reasons([waiting], [REFINE_LABEL], new Map([[7, null]])), [
      ["record", "ready-unwritten", null],
    ]);
    assert.deepEqual(reasons([waiting], [REFINE_LABEL], new Map([[7, T + MIN]])), [
      ["record", "ready-unwritten", null],
    ]);
    assert.deepEqual(reasons([waiting], [REFINE_LABEL], new Map([[7, T - MIN]])), [
      ["fix", "unready", "human"],
    ]);
    assert.deepEqual(reasons([waiting], [REFINE_LABEL]), [["fix", "unready", "human"]]);
  });

  it("整えの AI の番は、GitHub の姿で巻き戻さない", () => {
    assert.deepEqual(reasons([refining()], []), []);
  });
});
