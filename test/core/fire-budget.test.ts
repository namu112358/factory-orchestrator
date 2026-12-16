/**
 * 起動の口ごとの回数の見積もり（Issue #238。core/fire-budget.ts）。口の名前はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_FIRE_BUDGET,
  fireHoldUntil,
  firePortViews,
  hasRoom,
  orderByRoom,
  parseFireBudget,
  type FireBudget,
} from "../../src/core/fire-budget.ts";

const MIN = 60_000;
const T0 = Date.UTC(2031, 0, 6, 9, 0);
/** 1 時間に 10 回・残り 4 回でリファインメント・残り 2 回で実装を待たせる */
const SMALL: FireBudget = { limit: 10, windowMs: 60 * MIN, holdRefineAt: 4, holdImplementAt: 2 };

/** n 回、1 分おきに呼んだ時刻（いちばん新しいのが T0 - 1 分） */
const times = (n: number): number[] => Array.from({ length: n }, (_, i) => T0 - (n - i) * MIN);

describe("設定を読む", () => {
  it("無ければ既定（1 時間に 30 回・残り 10 回でリファインメント・残り 4 回で実装）", () => {
    assert.deepEqual(parseFireBudget({}), { budget: DEFAULT_FIRE_BUDGET, problems: [] });
    assert.deepEqual(DEFAULT_FIRE_BUDGET, {
      limit: 30,
      windowMs: 60 * MIN,
      holdRefineAt: 10,
      holdImplementAt: 4,
    });
  });

  it("書いた値を使う。合わない値は既定にして理由を残す", () => {
    assert.deepEqual(
      parseFireBudget({
        FIRE_LIMIT: "20",
        FIRE_LIMIT_WINDOW_MINUTES: "30",
        FIRE_HOLD_REFINE_AT: "6",
        FIRE_HOLD_IMPLEMENT_AT: "0",
      }).budget,
      { limit: 20, windowMs: 30 * MIN, holdRefineAt: 6, holdImplementAt: 0 },
    );
    const bad = parseFireBudget({
      FIRE_LIMIT: "0",
      FIRE_LIMIT_WINDOW_MINUTES: "2000",
      FIRE_HOLD_REFINE_AT: "30",
      FIRE_HOLD_IMPLEMENT_AT: "x",
    });
    assert.deepEqual(bad.budget, DEFAULT_FIRE_BUDGET);
    assert.equal(bad.problems.length, 4);
  });

  it("実装のしきい値がリファインメントのしきい値より大きければ、どちらも既定にして理由を残す（重さの順を逆にしない）", () => {
    const read = parseFireBudget({ FIRE_HOLD_REFINE_AT: "3", FIRE_HOLD_IMPLEMENT_AT: "5" });
    assert.deepEqual(read.budget, DEFAULT_FIRE_BUDGET);
    assert.equal(read.problems.length, 1);
    assert.deepEqual(
      parseFireBudget({ FIRE_HOLD_REFINE_AT: "5", FIRE_HOLD_IMPLEMENT_AT: "5" }).budget,
      { ...DEFAULT_FIRE_BUDGET, holdRefineAt: 5, holdImplementAt: 5 },
    );
  });

  it("リファインメントのしきい値だけを小さく置いたら、実装の既定もそれ以下に収める（両方を既定に戻さない）", () => {
    const read = parseFireBudget({ FIRE_HOLD_REFINE_AT: "3" });
    assert.deepEqual(read.budget, { ...DEFAULT_FIRE_BUDGET, holdRefineAt: 3, holdImplementAt: 3 });
    assert.deepEqual(read.problems, []);
  });

  it("上限を小さくしたら、しきい値の既定も上限未満に収める", () => {
    assert.deepEqual(parseFireBudget({ FIRE_LIMIT: "3" }).budget, {
      limit: 3,
      windowMs: 60 * MIN,
      holdRefineAt: 2,
      holdImplementAt: 2,
    });
  });
});

describe("仕事の重さの順に絞る", () => {
  it("残りが少ないほど、リファインメント → 実装の順に待たせる。直しとレビューの起こし直しは上限まで呼ぶ", () => {
    // 残り 5: どれも呼べる
    assert.equal(hasRoom(5, "refine", SMALL), true);
    // 残り 4: リファインメントは待つ・実装は呼べる
    assert.equal(hasRoom(6, "refine", SMALL), false);
    assert.equal(hasRoom(6, "implement", SMALL), true);
    // 残り 2: 実装も待つ・直しは呼べる
    assert.equal(hasRoom(8, "implement", SMALL), false);
    assert.equal(hasRoom(8, "fix", SMALL), true);
    assert.equal(hasRoom(9, "rereview", SMALL), true);
    // 上限に達したら、直しも後ろに回す（待たせはしない。429 の今の動きに任せる）
    assert.equal(hasRoom(10, "fix", SMALL), false);
  });
});

describe("待たせるか・いつ空くか", () => {
  it("呼べる口が 1 つでもあれば待たせない（控えの口で起動する）", () => {
    const calls = new Map([
      ["login:dev-a", times(6)],
      ["login:dev-a#2", times(1)],
    ]);
    assert.equal(fireHoldUntil(["login:dev-a", "login:dev-a#2"], calls, "refine", SMALL, T0), null);
    assert.deepEqual(orderByRoom(["login:dev-a", "login:dev-a#2"], calls, "refine", SMALL, T0), [
      "login:dev-a#2",
      "login:dev-a",
    ]);
  });

  it("どの口も残りが少なければ、呼べる回数まで減るいちばん早い時刻まで待たせる", () => {
    // 6 回呼んだ（残り 4）。リファインメントは 5 回まで減れば呼べる: いちばん古い 1 回が幅の外へ出る時刻
    const calls = new Map([["default", times(6)]]);
    assert.equal(fireHoldUntil(["default"], calls, "refine", SMALL, T0), T0 - 6 * MIN + 60 * MIN);
    assert.equal(fireHoldUntil(["default"], calls, "implement", SMALL, T0), null);
    assert.equal(fireHoldUntil(["default"], calls, "fix", SMALL, T0), null);
    // 9 回呼んだ（残り 1）。実装は 7 回まで減れば呼べる: 古い 2 回が出る時刻
    const nine = new Map([["default", times(9)]]);
    assert.equal(fireHoldUntil(["default"], nine, "implement", SMALL, T0), T0 - 8 * MIN + 60 * MIN);
  });

  it("幅の外の呼び出しは数えない（1 時間たてば待たせない）", () => {
    const calls = new Map([["default", times(10)]]);
    assert.equal(fireHoldUntil(["default"], calls, "refine", SMALL, T0 + 60 * MIN), null);
  });

  it("429 の待ちの中の口は、数えが少なくても残りが無いと扱う。空くのは 429 の待ちの終わりと数えで空く時刻の遅いほう", () => {
    const ports = ["login:dev-a", "login:dev-a#2"];
    // 1 つめは 429 の待ちの中（数えは 0）・2 つめは残りが少ない: 控えの口を使わず待たせ、早く空くほう（1 つめの待ちの終わり）で見直す
    const calls = new Map([["login:dev-a#2", times(6)]]);
    const limited = new Map([["login:dev-a", T0 + 30 * MIN]]);
    assert.equal(fireHoldUntil(ports, calls, "refine", SMALL, T0, limited), T0 + 30 * MIN);
    // 1 つめの待ちが長ければ、2 つめが数えで空く時刻
    const longer = new Map([["login:dev-a", T0 + 90 * MIN]]);
    assert.equal(fireHoldUntil(ports, calls, "refine", SMALL, T0, longer), T0 - 6 * MIN + 60 * MIN);
    // 429 の待ちの中で数えも多い口は、遅いほう（数えで空く時刻）
    const both = new Map([["login:dev-a", times(6)]]);
    const shortLimit = new Map([["login:dev-a", T0 + 5 * MIN]]);
    assert.equal(
      fireHoldUntil(["login:dev-a"], both, "refine", SMALL, T0, shortLimit),
      T0 - 6 * MIN + 60 * MIN,
    );
    // 直しは待たせない（429 の待ちは起動の受け手に任せる）。待ちが過ぎた覚えは見ない
    assert.equal(fireHoldUntil(ports, calls, "fix", SMALL, T0, limited), null);
    assert.equal(
      fireHoldUntil(
        ["login:dev-a"],
        new Map(),
        "refine",
        SMALL,
        T0,
        new Map([["login:dev-a", T0]]),
      ),
      null,
    );
  });

  it("口が無ければ待たせない（起動の受け手が人の番にする）", () => {
    assert.equal(fireHoldUntil([], new Map(), "refine", SMALL, T0), null);
  });
});

describe("口ごとの様子（/state）", () => {
  it("呼んだ口だけ、この幅の回数・残り・待たせている仕事を出す", () => {
    const calls = new Map([
      ["login:dev-a", times(9)],
      ["default", times(2)],
      ["login:dev-b", [T0 - 2 * 60 * MIN]],
    ]);
    assert.deepEqual(firePortViews(calls, SMALL, T0), [
      { port: "default", calls: 2, remaining: 8, holding: [] },
      { port: "login:dev-a", calls: 9, remaining: 1, holding: ["refine", "implement"] },
    ]);
  });
});
