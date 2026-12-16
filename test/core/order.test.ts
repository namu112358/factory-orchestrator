import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkOrder, isOrdered } from "../../src/core/order.ts";
import { afterForwardFailure, MAX_FORWARD_ATTEMPTS } from "../../src/core/retry.ts";
import { decide, initialState } from "../../src/core/turn.ts";
import type { IssueState, TurnEvent } from "../../src/core/types.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;

describe("出来事の順（古い出来事を捨てる）", () => {
  it("まだ時刻を持たなければ、どの出来事も古くなく、出来事の時刻を覚える", () => {
    assert.deepEqual(checkOrder(null, { type: "ready", at: T }), { stale: false, lastAt: T });
  });

  it("最後の時刻より古い出来事は古い。最後の時刻は変えない", () => {
    assert.deepEqual(checkOrder(T, { type: "ready", at: T - 1 }), { stale: true, lastAt: T });
  });

  it("同じ時刻は古くない（届いた順に判定する）。新しい出来事で最後の時刻を進める", () => {
    assert.deepEqual(checkOrder(T, { type: "unready", at: T }), { stale: false, lastAt: T });
    assert.deepEqual(checkOrder(T, { type: "merged", at: T + MIN }), {
      stale: false,
      lastAt: T + MIN,
    });
  });

  it("生存の知らせ・回を取る出来事・番に関係のないラベル（touch）は順に依らない。古くても捨てず、最後の時刻を動かさない", () => {
    for (const event of [
      { type: "heartbeat", run: 1, at: T - MIN },
      { type: "claim", run: 1, at: T - MIN },
      { type: "touch", at: T - MIN },
      { type: "touch", at: T + MIN },
    ] as TurnEvent[]) {
      assert.equal(isOrdered(event), false);
      assert.deepEqual(checkOrder(T, event), { stale: false, lastAt: T });
      assert.deepEqual(checkOrder(null, event), { stale: false, lastAt: null });
    }
  });

  it("ほかの出来事は、どれも順に意味を持つ", () => {
    const types: TurnEvent["type"][] = [
      "ready",
      "unready",
      "pr-opened",
      "pr-ready",
      "ci-failed",
      "review-changes",
      "blocked",
      "merged",
      "closed",
    ];
    for (const type of types) {
      assert.equal(isOrdered({ type, at: T } as TurnEvent), true, type);
    }
  });

  it("例: ready（t0）が遅れて届いても、unready（t1）の後なら番は人の番のまま", () => {
    let state: IssueState = initialState(7);
    let lastAt: number | null = null;
    const deliver = (event: TurnEvent) => {
      const order = checkOrder(lastAt, event);
      lastAt = order.lastAt;
      if (!order.stale) state = decide(state, event).state;
      return order.stale;
    };
    // ready（t0）は指揮に届かず受け箱に残る。unready（t1）が先に届く
    assert.equal(deliver({ type: "unready", at: T + MIN }), false);
    // 毎時の渡し直しで ready（t0）が届く: 古いので捨てる
    assert.equal(deliver({ type: "ready", at: T }), true);
    assert.equal(state.turn, "human");
  });
});

describe("渡し直しの失敗の回数", () => {
  it("決まった回数に達するまでは飛ばさず、達したら飛ばす", () => {
    let attempts = 0;
    for (let i = 1; i < MAX_FORWARD_ATTEMPTS; i++) {
      const r = afterForwardFailure(attempts);
      assert.deepEqual(r, { attempts: i, skip: false });
      attempts = r.attempts;
    }
    assert.deepEqual(afterForwardFailure(attempts), { attempts: MAX_FORWARD_ATTEMPTS, skip: true });
  });
});
