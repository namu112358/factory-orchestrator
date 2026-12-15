import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AI_DEADLINE_MS, OUTSIDE_DEADLINE_MS, START_DEADLINE_MS } from "../../src/core/rules.ts";
import {
  awaitingFire,
  claimRun,
  finishRun,
  fireFailed,
  jobOf,
  parseClaimInput,
  parseDoneInput,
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
  add: ["status:needs-human"],
  remove: ["status:ready", "status:in-progress"],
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
      { type: "label", issue: 7, add: ["status:in-progress"], remove: ["status:ready"] },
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
        add: ["status:blocked-question"],
        remove: ["status:ready", "status:in-progress"],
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
