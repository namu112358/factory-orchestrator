import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { expire, nextAlarm } from "../../src/core/deadline.ts";
import {
  AI_DEADLINE_MS,
  FIX_DEADLINE_MS,
  OUTSIDE_DEADLINE_MS,
  START_DEADLINE_MS,
} from "../../src/core/rules.ts";
import { decide, initialState } from "../../src/core/turn.ts";
import type { IssueState } from "../../src/core/types.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;
const state = (o: Partial<IssueState> = {}): IssueState => ({ ...initialState(7), ...o });
const working = (o: Partial<IssueState> = {}) =>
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
    assert.deepEqual(r.state, {
      ...working(),
      run: 2,
      claimed: false,
      expired: 0,
      stalled: 1,
      deadline: T + START_DEADLINE_MS,
    });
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
        add: ["status:needs-human"],
        remove: ["status:ready", "status:in-progress", "status:blocked-question"],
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
      add: ["status:needs-human"],
      remove: ["status:ready", "status:in-progress", "status:blocked-question"],
    });
  });

  it("着手までの期限（回が取られない）も、期限切れに数える", () => {
    const starting = state({ turn: "ai", run: 1, claimed: false, deadline: T });
    const first = expire(starting, T);
    assert.deepEqual(first.actions, [{ type: "fire", issue: 7, run: 2, job: "implement" }]);
    assert.equal(expire(first.state, T + START_DEADLINE_MS).state.turn, "human");
  });

  it("Pullfrog の指摘が 30 分直されない: 人の番のまま期限を消し、status:needs-human を写す", () => {
    const changes = state({ turn: "outside", run: 1, deadline: T + OUTSIDE_DEADLINE_MS });
    const fix = decide(changes, { type: "review-changes", at: T }).state;
    assert.equal(expire(fix, T + FIX_DEADLINE_MS - 1).accepted, false);
    const r = expire(fix, T + FIX_DEADLINE_MS);
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.deadline, null);
    assert.deepEqual(r.actions, [
      {
        type: "label",
        issue: 7,
        add: ["status:needs-human"],
        remove: ["status:ready", "status:in-progress", "status:blocked-question"],
      },
    ]);
    assert.equal(expire(r.state, T + 2 * FIX_DEADLINE_MS).accepted, false, "2 回は写さない");
  });

  it("同じ時刻で 2 回呼んでも、2 回めは何もしない", () => {
    const first = expire(working(), T);
    assert.equal(expire(first.state, T).accepted, false);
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
