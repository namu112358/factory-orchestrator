import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AI_DEADLINE_MS,
  MAX_FIRE_WAIT_MS,
  OUTSIDE_DEADLINE_MS,
  START_DEADLINE_MS,
} from "../../src/core/rules.ts";
import {
  awaitingFire,
  claimRun,
  finishRun,
  fireFailed,
  jobOf,
  parseClaimInput,
  parseDoneInput,
  fireStarted,
  fireWaitedTooLong,
  holdForFire,
  labelFits,
  postponeStart,
} from "../../src/core/run.ts";
import { initialState } from "../../src/core/turn.ts";
import type { IssueState } from "../../src/core/types.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;
const state = (o: Partial<IssueState> = {}): IssueState => ({ ...initialState(7), ...o });
/** 関門を通った直後（回 1・まだ取られていない） */
const started = (o: Partial<IssueState> = {}) =>
  state({ turn: "ai", run: 1, claimed: false, deadline: T + START_DEADLINE_MS, ...o });
const needsHuman = {
  type: "label",
  issue: 7,
  add: ["needs:help"],
  remove: [
    "status:ready",
    "status:in-progress",
    "needs:answer",
    "refine",
    "refine:auto",
    "status:blocked-question",
    "status:needs-human",
  ],
};

describe("本文の確かめ", () => {
  it("/claim は Issue と回が 1 以上の整数のときだけ受ける", () => {
    assert.deepEqual(parseClaimInput({ issue: 7, run: 2 }), { issue: 7, run: 2 });
    for (const bad of [null, [], {}, { issue: 7 }, { issue: 0, run: 1 }, { issue: 7, run: 1.5 }]) {
      assert.equal(parseClaimInput(bad), null, JSON.stringify(bad));
    }
  });

  it("/done は終わり方が 3 つのどれかのときだけ受ける", () => {
    assert.deepEqual(parseDoneInput({ issue: 7, run: 2, outcome: "blocked" }), {
      issue: 7,
      run: 2,
      outcome: "blocked",
    });
    assert.equal(parseDoneInput({ issue: 7, run: 2, outcome: "merged" }), null);
    assert.equal(parseDoneInput({ issue: 7, run: 2 }), null);
  });
});

describe("回を取る（claimRun）", () => {
  it("AI の番: 今の回を、まだ取られていなければ取れる。取ると status:in-progress を写す", () => {
    const r = claimRun(started(), 1, T);
    assert.equal(r.accepted, true);
    assert.equal(r.state.claimed, true);
    assert.equal(r.state.deadline, T + AI_DEADLINE_MS);
    assert.deepEqual(r.actions, [
      {
        type: "label",
        issue: 7,
        add: ["status:in-progress"],
        remove: [
          "status:ready",
          "needs:answer",
          "needs:help",
          "refine",
          "refine:auto",
          "status:blocked-question",
          "status:needs-human",
        ],
      },
    ]);
  });

  it("AI の番: 取られた後・古い回・新しすぎる回は取れない", () => {
    assert.equal(claimRun(started({ claimed: true }), 1, T).accepted, false);
    assert.equal(claimRun(started({ run: 2 }), 1, T).accepted, false);
    assert.equal(claimRun(started(), 2, T).accepted, false);
  });

  it("外の番（レビューの起こし直し）: 回が今のものなら取れ、状態は変えない", () => {
    const outside = state({ turn: "outside", run: 2, deadline: T });
    const r = claimRun(outside, 2, T);
    assert.equal(r.accepted, true);
    assert.deepEqual(r.state, outside);
    assert.deepEqual(r.actions, []);
    assert.equal(claimRun(outside, 1, T).accepted, false);
  });

  it("人の番・待ちの番・終わりでは取れない（仕事が無い）", () => {
    for (const turn of ["human", "waiting", "done"] as const) {
      assert.equal(jobOf(state({ turn })), null);
      assert.equal(claimRun(state({ turn, run: 1 }), 1, T).accepted, false);
    }
  });
});

describe("終わりを受ける（finishRun）", () => {
  const working = started({ claimed: true, deadline: T + AI_DEADLINE_MS });

  it("PR を作った: AI の番なら外の番にする。PR の出来事が先に届いて外の番なら、何もしない", () => {
    const r = finishRun(working, 1, "pr-created", T);
    assert.equal(r.state.turn, "outside");
    assert.equal(r.state.deadline, T + OUTSIDE_DEADLINE_MS);
    assert.equal(finishRun(r.state, 1, "pr-created", T + MIN).accepted, false);
  });

  it("確認事項で止まった: 人の番にして status:blocked-question を写す", () => {
    const r = finishRun(working, 1, "blocked", T);
    assert.equal(r.state.turn, "human");
    assert.deepEqual(r.actions, [
      {
        type: "label",
        issue: 7,
        add: ["needs:answer"],
        remove: [
          "status:ready",
          "status:in-progress",
          "needs:help",
          "refine",
          "refine:auto",
          "status:blocked-question",
          "status:needs-human",
        ],
      },
    ]);
  });

  it("失敗した: 人の番にして status:needs-human を写す", () => {
    const r = finishRun(working, 1, "failed", T);
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.deadline, null);
    assert.deepEqual(r.actions, [needsHuman]);
  });

  it("回が古い・終わった Issue では何もしない", () => {
    assert.equal(finishRun(working, 0, "failed", T).accepted, false);
    assert.equal(finishRun(state({ turn: "done", run: 1 }), 1, "failed", T).accepted, false);
  });
});

describe("起動の失敗と遅れ", () => {
  it("その回の起動を待っているか: 回と仕事が合い、実装ならまだ取られていない", () => {
    assert.equal(awaitingFire(started(), 1, "implement"), true);
    assert.equal(awaitingFire(started(), 1, "rereview"), false);
    assert.equal(awaitingFire(started(), 2, "implement"), false);
    assert.equal(awaitingFire(started({ claimed: true }), 1, "implement"), false);
    assert.equal(awaitingFire(state({ turn: "outside", run: 1 }), 1, "rereview"), true);
  });

  it("起動できなかった: 待っている回なら人の番にして status:needs-human を写す。待っていなければ何もしない", () => {
    const r = fireFailed(started(), 1, "implement");
    assert.equal(r.state.turn, "human");
    assert.deepEqual(r.actions, [needsHuman]);
    assert.equal(fireFailed(started({ run: 2 }), 1, "implement").accepted, false);
    assert.equal(fireFailed(started({ claimed: true }), 1, "implement").accepted, false);
  });

  it("起動を遅らせた: 期限を「起動できる時刻 + 着手までの期限」より短くしない", () => {
    const later = T + 60 * MIN;
    const r = postponeStart(started(), 1, "implement", later);
    assert.equal(r.accepted, true);
    assert.equal(r.state.deadline, later + START_DEADLINE_MS);
    assert.deepEqual(r.actions, []);
    assert.equal(postponeStart(started(), 1, "implement", T - MIN).accepted, false, "縮めない");
    assert.equal(postponeStart(started({ run: 2 }), 1, "implement", later).accepted, false);
    const outside = state({ turn: "outside", run: 1, deadline: T });
    assert.equal(
      postponeStart(outside, 1, "rereview", later).state.deadline,
      later + OUTSIDE_DEADLINE_MS,
    );
  });
});

describe("起動を待つ回の期限（holdForFire・fireStarted）", () => {
  it("起動できたら、着手の期限を起動できた時刻から数え直す（実装の、まだ取られていない回だけ）", () => {
    const at = T + 20 * MIN;
    assert.equal(fireStarted(started(), 1, "implement", at).state.deadline, at + START_DEADLINE_MS);
    assert.equal(fireStarted(started({ claimed: true }), 1, "implement", at).accepted, false);
    assert.equal(fireStarted(started(), 2, "implement", at).accepted, false, "前の回");
    const outside = state({ turn: "outside", run: 1, deadline: T + OUTSIDE_DEADLINE_MS + at });
    assert.equal(
      fireStarted(outside, 1, "rereview", at).accepted,
      false,
      "外の番の期限がもっと先なら縮めない",
    );
  });

  it("レビューの起こし直しが遅れた後に起動できたら、そこから外の番の期限（4 時間）を待つ（Issue #122）", () => {
    const outside = state({ turn: "outside", run: 2, deadline: T + OUTSIDE_DEADLINE_MS });
    // /fire が 429 で遅れた: 待つ間の期限は、最初に試みた時刻 + MAX_FIRE_WAIT_MS で頭打ち
    const held = holdForFire(outside, "rereview", { notBefore: T + 5 * MIN, since: T }, T);
    assert.equal(held.state.deadline, T + MAX_FIRE_WAIT_MS, "起動を待つ間は、あきらめる時刻で切る");
    // 10 分後に起動できた: 起動できた時刻から 4 時間に延ばす
    const at = T + 10 * MIN;
    const fired = fireStarted(held.state, 2, "rereview", at);
    assert.equal(fired.state.deadline, at + OUTSIDE_DEADLINE_MS);
    assert.deepEqual(fired.actions, []);
    assert.equal(
      fireStarted(fired.state, 2, "rereview", at).accepted,
      false,
      "同じ知らせは何もしない",
    );
    assert.equal(fireStarted(held.state, 1, "rereview", at).accepted, false, "前の回");
    const approval = { ...held.state, passed: true, deadline: null };
    assert.equal(
      fireStarted(approval, 2, "rereview", at).accepted,
      false,
      "Approve 待ちに期限を付けない",
    );
  });

  it("起動を待っている回は、期限切れにせず期限を延ばす（次に試せる時刻、過ぎていれば今から）", () => {
    const due = started({ deadline: T });
    const wait = { notBefore: T + 5 * MIN, since: T - 10 * MIN };
    const r = holdForFire(due, "implement", wait, T);
    assert.equal(r.state.deadline, T + 5 * MIN + START_DEADLINE_MS);
    assert.equal(r.state.run, 1);
    assert.equal(r.state.expired, 0);
    assert.deepEqual(r.actions, []);
    const late = holdForFire(due, "implement", { notBefore: T - MIN, since: T - 10 * MIN }, T);
    assert.equal(late.state.deadline, T + START_DEADLINE_MS, "受け直しが遅れているときは今から");
    const outside = state({ turn: "outside", run: 1, deadline: T });
    assert.equal(
      holdForFire(outside, "rereview", { notBefore: T - MIN, since: T - 10 * MIN }, T).state
        .deadline,
      T - 10 * MIN + MAX_FIRE_WAIT_MS,
      "起こし直しの起動を待つ間は、あきらめる時刻（最初の試み + 1 時間）まで待つ。起動できたら fireStarted が 4 時間に延ばす",
    );
  });

  it("最初に試みてから上限を過ぎたら、起動をあきらめて人の番にする", () => {
    const due = started({ deadline: T });
    const since = T - MAX_FIRE_WAIT_MS;
    const r = holdForFire(due, "implement", { notBefore: T + MIN, since }, T);
    assert.equal(r.state.turn, "human");
    assert.deepEqual(r.actions, [needsHuman]);
    assert.equal(fireWaitedTooLong(since, T), true);
    assert.equal(fireWaitedTooLong(since + 1, T), false);
  });

  it("その回をもう待っていない（取られた・回が古い）なら何もしない", () => {
    const wait = { notBefore: T, since: T - MAX_FIRE_WAIT_MS };
    assert.equal(holdForFire(started({ claimed: true }), "implement", wait, T).accepted, false);
    assert.equal(holdForFire(state({ turn: "human" }), "implement", wait, T).accepted, false);
  });
});

describe("起動を待つ長さの上限（頭打ち）とラベルの写しの合い方", () => {
  it("待つ間の期限は、最初に試みた時刻 + 上限より先にしない", () => {
    const due = started({ deadline: T });
    const since = T - 10 * MIN;
    const r = holdForFire(due, "implement", { notBefore: T + 2 * 60 * MIN, since }, T);
    assert.equal(r.state.deadline, since + MAX_FIRE_WAIT_MS);
    const p = postponeStart(started(), 1, "implement", T + 2 * 60 * MIN, since + MAX_FIRE_WAIT_MS);
    assert.equal(p.state.deadline, since + MAX_FIRE_WAIT_MS);
  });

  it("写しのラベルが今の番に合うか", () => {
    assert.equal(labelFits(started({ claimed: true }), "status:in-progress"), true);
    assert.equal(labelFits(started(), "status:in-progress"), false, "まだ取っていない");
    assert.equal(labelFits(state({ turn: "outside" }), "status:in-progress"), true);
    assert.equal(labelFits(state({ turn: "human" }), "needs:help"), true);
    assert.equal(labelFits(state({ turn: "human" }), "needs:answer"), true);
    assert.equal(labelFits(started(), "needs:help"), false, "人の番の写しは、AI の番では古い");
    assert.equal(labelFits(state({ turn: "waiting" }), "needs:help"), false);
    assert.equal(labelFits(state({ turn: "done" }), "status:in-progress"), false);
    assert.equal(labelFits(state({ turn: "human" }), "status:ready"), false);
  });
});
