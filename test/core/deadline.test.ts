import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { expire, nextAlarm } from "../../src/core/deadline.ts";
import {
  AI_DEADLINE_MS,
  FIX_DEADLINE_MS,
  OUTSIDE_DEADLINE_MS,
  START_DEADLINE_MS,
} from "../../src/core/rules.ts";
import { decide } from "../../src/core/turn.ts";
import type { IssueState } from "../../src/core/types.ts";
import { restate, stateOf, view, type StateInput } from "./states.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;
const state = (o: StateInput = {}): IssueState => stateOf(7, o);
const working = (o: StateInput = {}) =>
  state({ turn: "ai", run: 1, claimed: true, deadline: T, ...o });

describe("期限切れ（expire）", () => {
  it("期限の前・期限が無いときは何もしない", () => {
    assert.equal(expire(working(), T - 1).accepted, false);
    assert.equal(expire(state({ turn: "human" }), T).accepted, false);
    assert.equal(expire(state({ turn: "waiting", waitingSince: T }), T).accepted, false);
  });

  it("AI の番の 1 回め: 同じ仕事を出し直す（回の番号を 1 つ上げ、着手までの期限を付け直す）", () => {
    const r = expire(working(), T);
    assert.equal(r.accepted, true);
    assert.deepEqual(
      r.state,
      restate(working(), {
        run: 2,
        claimed: false,
        expired: 0,
        stalled: 1,
        deadline: T + START_DEADLINE_MS,
      }),
    );
    assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "implement" }]);
  });

  it("出し直した後に古い回が取りに来ても取れず、新しい回は取れる", () => {
    const reissued = expire(working(), T).state;
    assert.equal(decide(reissued, { type: "claim", run: 1, at: T + MIN }).accepted, false);
    assert.equal(decide(reissued, { type: "claim", run: 2, at: T + MIN }).accepted, true);
  });

  it("着手しない期限切れが 2 回続いたら、人の番にして status:needs-human を写す", () => {
    const starting = state({ turn: "ai", run: 1, claimed: false, deadline: T });
    const first = expire(starting, T);
    assert.equal(first.state.expired, 1);
    const second = expire(first.state, first.state.deadline ?? 0);
    assert.equal(second.state.turn, "human");
    assert.equal(second.state.deadline, null);
    assert.equal(second.state.expired, 2);
    assert.equal(second.state.run, 2, "人の番にするときは、回を出さない");
    assert.deepEqual(second.actions, [
      {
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
      },
    ]);
  });

  it("前の回が空振りでも、出し直した回が取った後に黙ったら、人の番でなく出し直す（着手しない数は、取ると 0 に戻る）", () => {
    const starting = state({ turn: "ai", run: 1, claimed: false, deadline: T });
    const reissued = expire(starting, T).state;
    assert.equal(reissued.expired, 1);
    const claimed = decide(reissued, { type: "claim", run: 2, at: T + MIN }).state;
    assert.equal(claimed.expired, 0, "着手したので 0 に戻る");
    const alive = decide(claimed, { type: "heartbeat", run: 2, at: T + 2 * MIN }).state;
    assert.equal(alive.deadline, T + 2 * MIN + AI_DEADLINE_MS, "知らせで期限が延びる");
    assert.equal(expire(alive, T + 3 * MIN).accepted, false, "延びた期限の前は切れない");
    const r = expire(alive, alive.deadline ?? 0);
    assert.deepEqual(
      [r.state.turn, r.state.run, r.state.expired, r.state.stalled],
      ["ai", 3, 0, 1],
    );
  });

  it("取る → 黙る を 2 回くり返したら、人の番にする（取っても、黙った数は 0 に戻らない）", () => {
    let s = working();
    const first = expire(s, T);
    assert.deepEqual([first.state.turn, first.state.run, first.state.stalled], ["ai", 2, 1]);
    s = decide(first.state, { type: "claim", run: 2, at: T + MIN }).state;
    assert.equal(s.stalled, 1, "取っても戻らない");
    const second = expire(s, s.deadline ?? 0);
    assert.equal(second.state.turn, "human");
    assert.equal(second.state.stalled, 2);
    assert.equal(second.state.run, 2, "人の番にするときは、回を出さない");
    assert.equal(second.actions[0]?.type, "label");
  });

  it("黙る・空振りが混ざっても、出し直しは限りがある（どちらかが 2 回になれば人の番）", () => {
    let s = working();
    let launches = 0;
    for (const claimNext of [false, true, false, true, false, true]) {
      if (s.turn !== "ai") break;
      const r = expire(s, s.deadline ?? 0);
      s = r.state;
      if (s.turn !== "ai") break;
      launches++;
      if (claimNext)
        s = decide(s, { type: "claim", run: s.run, at: (s.deadline ?? 0) - MIN }).state;
    }
    assert.equal(s.turn, "human");
    assert.ok(launches <= 3, `出し直しは ${launches} 回`);
  });

  it("番が移れば、どちらの数も 0 に戻る", () => {
    const stalled = expire(working(), T).state;
    const claimed = decide(stalled, { type: "claim", run: 2, at: T + MIN }).state;
    const out = decide(claimed, { type: "pr-opened", at: T + 2 * MIN }).state;
    assert.deepEqual([out.turn, out.expired, out.stalled], ["outside", 0, 0]);
  });

  it("PR ができて外の番に移れば、続いた期限切れの数は 0 に戻る", () => {
    const reissued = expire(working(), T).state;
    const r = decide(reissued, { type: "pr-opened", at: T + MIN });
    assert.equal(r.state.expired, 0);
  });

  it("外の番の 1 回め: レビューの起こし直しを頼み、30 分の期限を付け直す。2 回めで人の番", () => {
    const out = state({ turn: "outside", run: 1, deadline: T });
    const first = expire(out, T + MIN);
    assert.equal(first.state.turn, "outside");
    assert.equal(first.state.run, 2);
    assert.equal(first.state.deadline, T + MIN + OUTSIDE_DEADLINE_MS);
    assert.deepEqual(first.actions, [{ type: "fire", issue: 7, run: 2, job: "rereview" }]);
    const second = expire(first.state, first.state.deadline ?? 0);
    assert.equal(second.state.turn, "human");
    assert.deepEqual(second.actions[0], {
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
    });
  });

  it("着手までの期限（回が取られない）も、期限切れに数える", () => {
    const starting = state({ turn: "ai", run: 1, claimed: false, deadline: T });
    const first = expire(starting, T);
    assert.deepEqual(first.actions, [{ type: "fire", issue: 7, run: 2, job: "implement" }]);
    assert.equal(expire(first.state, T + START_DEADLINE_MS).state.turn, "human");
  });

  it("前の決まりの直し待ち（古い行）が 30 分直されない: 人の番のまま期限を消し、status:needs-human を写す", () => {
    // #51 から、指摘は直しの AI の番（fix）にするので、直し待ちは前から台帳にある行だけ
    const fix = state({ turn: "human", run: 1, deadline: T + FIX_DEADLINE_MS });
    assert.equal(expire(fix, T + FIX_DEADLINE_MS - 1).accepted, false);
    const r = expire(fix, T + FIX_DEADLINE_MS);
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.deadline, null);
    assert.deepEqual(r.actions, [
      {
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
      },
    ]);
    assert.equal(expire(r.state, T + 2 * FIX_DEADLINE_MS).accepted, false, "2 回は写さない");
  });

  it("同じ時刻で 2 回呼んでも、2 回めは何もしない", () => {
    const first = expire(working(), T);
    assert.equal(expire(first.state, T).accepted, false);
  });
});

describe("AI の番の期限と生存（#48）", () => {
  const claimAt = T;
  const claimed = () =>
    decide(state({ turn: "ai", run: 1, claimed: false, deadline: T + START_DEADLINE_MS }), {
      type: "claim",
      run: 1,
      at: claimAt,
    }).state;

  it("期限の長さは 20 分（目安の 15〜30 分の中。本物の記録の間隔から決めた）", () => {
    assert.equal(AI_DEADLINE_MS, 20 * MIN);
    assert.ok(AI_DEADLINE_MS >= 15 * MIN && AI_DEADLINE_MS <= 30 * MIN);
  });

  it("延びる: 生存が届くたびに、届いた時刻から AI_DEADLINE_MS に延び、期限の前は切れない", () => {
    let s = claimed();
    assert.equal(s.deadline, claimAt + AI_DEADLINE_MS);
    // 期限の半分ごとに知らせる。最初の期限を過ぎても切れない
    for (let at = claimAt + AI_DEADLINE_MS / 2; at <= claimAt + 3 * AI_DEADLINE_MS;) {
      assert.equal(expire(s, at).accepted, false, "期限の前は切れない");
      const r = decide(s, { type: "heartbeat", run: 1, at });
      assert.equal(r.accepted, true);
      assert.equal(r.state.deadline, at + AI_DEADLINE_MS);
      s = r.state;
      at += AI_DEADLINE_MS / 2;
    }
    assert.deepEqual([s.turn, s.run, s.stalled], ["ai", 1, 0]);
  });

  it("延びない: 古い知らせ・別の回・まだ取っていない回・ほかの番では、期限を変えない", () => {
    const s = claimed();
    const before = s.deadline;
    assert.equal(before, claimAt + AI_DEADLINE_MS);
    for (const [label, from, run, at] of [
      ["今の期限より前に効く古い知らせ", s, 1, claimAt - MIN],
      ["別の回（新しすぎる）", s, 2, claimAt + MIN],
      ["別の回（古い）", s, 0, claimAt + MIN],
      ["まだ取っていない回", state({ turn: "ai", run: 1, claimed: false, deadline: T }), 1, T],
      ["外の番", state({ turn: "outside", run: 1, deadline: T }), 1, T + MIN],
      ["人の番", state({ turn: "human", run: 1 }), 1, T + MIN],
    ] as const) {
      const r = decide(from, { type: "heartbeat", run, at });
      assert.equal(r.accepted, false, label);
      assert.equal(r.state.deadline, from.deadline, label);
    }
  });

  it("短い期限での期限切れ: 最後の生存から AI_DEADLINE_MS で切れ、回を上げて出し直す", () => {
    const lastBeat = claimAt + 7 * MIN;
    const alive = decide(claimed(), { type: "heartbeat", run: 1, at: lastBeat }).state;
    assert.equal(expire(alive, lastBeat + AI_DEADLINE_MS - 1).accepted, false);
    const r = expire(alive, lastBeat + AI_DEADLINE_MS);
    assert.equal(r.accepted, true);
    assert.deepEqual(
      [r.state.turn, r.state.run, view(r.state).claimed, r.state.stalled, r.state.deadline],
      ["ai", 2, false, 1, lastBeat + AI_DEADLINE_MS + START_DEADLINE_MS],
    );
    assert.deepEqual(
      r.actions.map((a) => a.type),
      ["fire"],
    );
  });

  it("古い回: 期限切れになった回が後から動き出しても、受け流す（延ばさない・取れない）", () => {
    const lastBeat = claimAt + 3 * MIN;
    const alive = decide(claimed(), { type: "heartbeat", run: 1, at: lastBeat }).state;
    const reissued = expire(alive, lastBeat + AI_DEADLINE_MS).state;
    const later = lastBeat + AI_DEADLINE_MS + MIN;
    const beat = decide(reissued, { type: "heartbeat", run: 1, at: later });
    assert.equal(beat.accepted, false, "前の回の生存では延ばさない");
    assert.deepEqual(beat.state, reissued);
    assert.equal(decide(reissued, { type: "claim", run: 1, at: later }).accepted, false);
    // 前の回の /done が 409 になることは、Worker のテスト（chaos.test.ts の 4.）で確かめる
    // 出し直した回は、取れば同じ短い期限で動く
    const next = decide(reissued, { type: "claim", run: 2, at: later });
    assert.equal(next.state.deadline, later + AI_DEADLINE_MS);
  });
});

describe("次のアラームの時刻（nextAlarm）", () => {
  it("期限を持つ Issue のうち、いちばん近い期限を返す", () => {
    assert.equal(
      nextAlarm([
        state({ issue: 1, turn: "ai", deadline: T + 30 * MIN }),
        state({ issue: 2, turn: "human" }),
        state({ issue: 3, turn: "outside", deadline: T + 10 * MIN }),
        state({ issue: 4, turn: "human", deadline: T + 20 * MIN }),
      ]),
      T + 10 * MIN,
    );
  });

  it("期限を持つ Issue が無ければ null", () => {
    assert.equal(nextAlarm([]), null);
    assert.equal(
      nextAlarm([state({ turn: "waiting", waitingSince: T }), state({ turn: "done" })]),
      null,
    );
  });
});
