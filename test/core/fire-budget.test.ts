/**
 * 起動の口ごとの回数の見積もり（core/fire-budget.ts）。口の名前はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_FIRE_BUDGET,
  fireAccountViews,
  fireHoldUntil,
  FIRE_PORT_ORDERS,
  firePortViews,
  hasRoom,
  orderByRoom,
  parseFireBudget,
  parseFirePortOrder,
  type FireBudget,
  type FireCalls,
} from "../../src/dispatch/core/fire-budget.ts";
import { isFallbackPort } from "../../src/dispatch/core/ports.ts";
import { queueRank } from "../../src/flow/core/triage.ts";

const MIN = 60_000;
const T0 = Date.UTC(2031, 0, 6, 9, 0);
/** 1 時間に 10 回・残り 4 回でリファインメント・残り 2 回で実装を待たせる（アカウントは 1 時間に 15 回） */
const SMALL: FireBudget = {
  limit: 10,
  windowMs: 60 * MIN,
  holdRefineAt: 4,
  holdImplementAt: 2,
  accountLimit: 15,
};

/** n 回、1 分おきに呼んだ時刻（いちばん新しいのが T0 - 1 分） */
const times = (n: number): number[] => Array.from({ length: n }, (_, i) => T0 - (n - i) * MIN);

describe("設定を読む", () => {
  it("無ければ既定（1 時間に 30 回・残り 10 回でリファインメント・残り 4 回で実装・アカウントは 1 時間に 100 回）", () => {
    assert.deepEqual(parseFireBudget({}), { budget: DEFAULT_FIRE_BUDGET, problems: [] });
    assert.deepEqual(DEFAULT_FIRE_BUDGET, {
      limit: 30,
      windowMs: 60 * MIN,
      holdRefineAt: 10,
      holdImplementAt: 4,
      accountLimit: 100,
    });
  });

  it("書いた値を使う。合わない値は既定にして理由を残す", () => {
    assert.deepEqual(
      parseFireBudget({
        FIRE_LIMIT: "20",
        FIRE_LIMIT_WINDOW_MINUTES: "30",
        FIRE_HOLD_REFINE_AT: "6",
        FIRE_HOLD_IMPLEMENT_AT: "0",
        FIRE_LIMIT_PER_ACCOUNT: "50",
      }).budget,
      { limit: 20, windowMs: 30 * MIN, holdRefineAt: 6, holdImplementAt: 0, accountLimit: 50 },
    );
    const bad = parseFireBudget({
      FIRE_LIMIT: "0",
      FIRE_LIMIT_WINDOW_MINUTES: "2000",
      FIRE_HOLD_REFINE_AT: "30",
      FIRE_HOLD_IMPLEMENT_AT: "x",
      FIRE_LIMIT_PER_ACCOUNT: "-1",
    });
    assert.deepEqual(bad.budget, DEFAULT_FIRE_BUDGET);
    assert.equal(bad.problems.length, 5);
  });

  it("アカウントの上限がリファインメントのしきい値以下なら、既定にして理由を残す（アカウントの名前のある口がいつまでも空かない）", () => {
    const read = parseFireBudget({ FIRE_LIMIT_PER_ACCOUNT: "10" });
    assert.deepEqual(read.budget, DEFAULT_FIRE_BUDGET);
    assert.deepEqual(read.problems, ["FIRE_LIMIT_PER_ACCOUNT が合いません"]);
    assert.equal(parseFireBudget({ FIRE_LIMIT_PER_ACCOUNT: "11" }).budget.accountLimit, 11);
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
      accountLimit: 100,
    });
  });
});

describe("仕事の重さの順に絞る", () => {
  it("残りが少ないほど、リファインメント → 実装の順に待たせる。直しとレビューの起こし直しは上限まで呼ぶ", () => {
    // 残り 5: どれも呼べる
    assert.equal(hasRoom(5, { job: "refine" }, SMALL), true);
    // 残り 4: リファインメントは待つ・実装は呼べる
    assert.equal(hasRoom(6, { job: "refine" }, SMALL), false);
    assert.equal(hasRoom(6, { job: "implement" }, SMALL), true);
    // 自動の範囲の列のリファインメントは、実装と同じ所まで起動する
    const scope = { job: "refine", lane: "scope" } as const;
    assert.equal(hasRoom(6, { job: "refine", lane: "priority" }, SMALL), false);
    assert.equal(hasRoom(6, scope, SMALL), true);
    assert.equal(hasRoom(8, scope, SMALL), false);
    // 調査は、リファインメントと同じ線で、列も同じに分ける
    for (const lane of ["priority", "scope"] as const) {
      for (const calls of [5, 6, 8]) {
        const rooms = (["research", "refine"] as const).map((job) =>
          hasRoom(calls, { job, lane }, SMALL),
        );
        assert.equal(rooms[0], rooms[1], `${lane}:${calls}`);
      }
    }
    assert.equal(hasRoom(6, { job: "research" }, SMALL), false);
    // 残り 2: 実装も待つ・直しは呼べる
    assert.equal(hasRoom(8, { job: "implement" }, SMALL), false);
    assert.equal(hasRoom(8, { job: "fix" }, SMALL), true);
    assert.equal(hasRoom(9, { job: "rereview" }, SMALL), true);
    // 人が急がせた Issue は、残りが 1 回でもあれば待たせない
    for (const job of ["refine", "implement"] as const) {
      assert.equal(hasRoom(9, { job, rank: queueRank(["priority:p0"], false) }, SMALL), true);
      assert.equal(hasRoom(9, { job, rank: queueRank(["priority:p1"], false) }, SMALL), false);
    }
    // 上限に達したら、直しも後ろに回す（待たせはしない。429 の今の動きに任せる）
    assert.equal(hasRoom(10, { job: "fix" }, SMALL), false);
  });
});

describe("待たせるか・いつ空くか", () => {
  it("呼べる口が 1 つでもあれば待たせない（控えの口で起動する）", () => {
    const calls = new Map([
      ["login:dev-a", times(6)],
      ["login:dev-a#2", times(1)],
    ]);
    assert.equal(
      fireHoldUntil(["login:dev-a", "login:dev-a#2"], { job: "refine" }, T0, {
        calls,
        budget: SMALL,
      }),
      null,
    );
    assert.deepEqual(
      orderByRoom(["login:dev-a", "login:dev-a#2"], { job: "refine" }, T0, {
        calls,
        budget: SMALL,
      }),
      ["login:dev-a#2", "login:dev-a"],
    );
  });

  it("どの口も残りが少なければ、呼べる回数まで減るいちばん早い時刻まで待たせる", () => {
    // 6 回呼んだ（残り 4）。リファインメントは 5 回まで減れば呼べる: いちばん古い 1 回が幅の外へ出る時刻
    const calls = new Map([["default", times(6)]]);
    assert.equal(
      fireHoldUntil(["default"], { job: "refine" }, T0, { calls, budget: SMALL }),
      T0 - 6 * MIN + 60 * MIN,
    );
    assert.equal(
      fireHoldUntil(["default"], { job: "implement" }, T0, { calls, budget: SMALL }),
      null,
    );
    assert.equal(fireHoldUntil(["default"], { job: "fix" }, T0, { calls, budget: SMALL }), null);
    // 9 回呼んだ（残り 1）。実装は 7 回まで減れば呼べる: 古い 2 回が出る時刻
    const nine = new Map([["default", times(9)]]);
    assert.equal(
      fireHoldUntil(["default"], { job: "implement" }, T0, { calls: nine, budget: SMALL }),
      T0 - 8 * MIN + 60 * MIN,
    );
  });

  it("幅の外の呼び出しは数えない（1 時間たてば待たせない）", () => {
    const calls = new Map([["default", times(10)]]);
    assert.equal(
      fireHoldUntil(["default"], { job: "refine" }, T0 + 60 * MIN, { calls, budget: SMALL }),
      null,
    );
  });

  it("人が急がせた Issue は、呼べる口が 1 つも無いときだけ、空く時刻まで待たせる", () => {
    const ports = ["login:dev-a", "login:dev-a#2"];
    const work = { job: "implement", rank: queueRank(["priority:p0"], false) } as const;
    const calls = new Map([["login:dev-a#2", times(9)]]);
    const one = new Map([["login:dev-a", T0 + 90 * MIN]]);
    assert.equal(fireHoldUntil(ports, work, T0, { calls, budget: SMALL, limited: one }), null);
    const all = new Map([...one, ["login:dev-a#2", T0 + 70 * MIN]]);
    assert.equal(
      fireHoldUntil(ports, work, T0, { calls, budget: SMALL, limited: all }),
      T0 + 70 * MIN,
    );
  });

  it("429 の待ちの中の口は、数えが少なくても残りが無いと扱う。空くのは 429 の待ちの終わりと数えで空く時刻の遅いほう", () => {
    const ports = ["login:dev-a", "login:dev-a#2"];
    // 1 つめは 429 の待ちの中（数えは 0）・2 つめは残りが少ない: 控えの口を使わず待たせ、早く空くほう（1 つめの待ちの終わり）で見直す
    const calls = new Map([["login:dev-a#2", times(6)]]);
    const limited = new Map([["login:dev-a", T0 + 30 * MIN]]);
    assert.equal(
      fireHoldUntil(ports, { job: "refine" }, T0, { calls, budget: SMALL, limited }),
      T0 + 30 * MIN,
    );
    // 1 つめの待ちが長ければ、2 つめが数えで空く時刻
    const longer = new Map([["login:dev-a", T0 + 90 * MIN]]);
    assert.equal(
      fireHoldUntil(ports, { job: "refine" }, T0, { calls, budget: SMALL, limited: longer }),
      T0 - 6 * MIN + 60 * MIN,
    );
    // 429 の待ちの中で数えも多い口は、遅いほう（数えで空く時刻）
    const both = new Map([["login:dev-a", times(6)]]);
    const shortLimit = new Map([["login:dev-a", T0 + 5 * MIN]]);
    assert.equal(
      fireHoldUntil(["login:dev-a"], { job: "refine" }, T0, {
        calls: both,
        budget: SMALL,
        limited: shortLimit,
      }),
      T0 - 6 * MIN + 60 * MIN,
    );
    // 直しは待たせない（429 の待ちは起動の受け手に任せる）。待ちが過ぎた覚えは見ない
    assert.equal(fireHoldUntil(ports, { job: "fix" }, T0, { calls, budget: SMALL, limited }), null);
    assert.equal(
      fireHoldUntil(["login:dev-a"], { job: "refine" }, T0, {
        calls: new Map(),
        budget: SMALL,
        limited: new Map([["login:dev-a", T0]]),
      }),
      null,
    );
  });

  it("口が無ければ待たせない（起動の受け手が人の番にする）", () => {
    assert.equal(
      fireHoldUntil([], { job: "refine" }, T0, { calls: new Map(), budget: SMALL }),
      null,
    );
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
      {
        port: "login:dev-a",
        calls: 9,
        remaining: 1,
        holding: ["refine-priority", "refine-scope", "implement"],
      },
    ]);
  });

  it("口の holding はアカウントの残りも含めて判断する。fireAccounts は呼んだアカウントだけ、名前の順に出す", () => {
    const calls = new Map([
      ["login:dev-a", times(6)],
      ["login:dev-a#2", times(6)],
      ["login:dev-b", times(1)],
      ["default", times(3)],
      ["default#2", [T0 - 2 * 60 * MIN]],
    ]);
    const accounts = new Map([
      ["login:dev-a", "a1"],
      ["login:dev-a#2", "a1"],
      ["login:dev-b", "b1"],
      ["default#2", "c1"],
    ]);
    // a1 は 12 回（残り 3）: 口の残りは 4 でも、実装まで待たせる
    assert.deepEqual(firePortViews(calls, SMALL, T0, accounts), [
      { port: "default", calls: 3, remaining: 7, holding: [] },
      { port: "login:dev-a", calls: 6, remaining: 4, holding: ["refine-priority"] },
      { port: "login:dev-a#2", calls: 6, remaining: 4, holding: ["refine-priority"] },
      { port: "login:dev-b", calls: 1, remaining: 9, holding: [] },
    ]);
    // SMALL の accountLimit は 15。12 回で残り 3（≤ 4: リファインメントを待たせる・> 2: 実装は呼べる）
    assert.deepEqual(fireAccountViews(calls, SMALL, T0, accounts), [
      { account: "a1", calls: 12, remaining: 3, holding: ["refine-priority"] },
      { account: "b1", calls: 1, remaining: 14, holding: [] },
    ]);
    const tight = { ...SMALL, accountLimit: 13 };
    assert.deepEqual(
      firePortViews(calls, tight, T0, accounts).find((v) => v.port === "login:dev-a")?.holding,
      ["refine-priority", "refine-scope", "implement"],
    );
  });
});

describe("アカウントの段（Issue #306）", () => {
  const FOUR = ["login:dev-a", "login:dev-a#2", "login:dev-a#3", "default#2"];
  /** 4 つの口が、それぞれ 25 回ずつ呼んだ */
  const quarter = () => new Map(FOUR.map((port) => [port, times(25)]));

  it("同じアカウントの名前の口が 4 つあり、それぞれ 25 回ずつ呼んだ後は、どの口も（口の残りが 5 あっても）起動を待たせる", () => {
    const budget = DEFAULT_FIRE_BUDGET;
    const calls = quarter();
    const accounts = new Map(FOUR.map((port) => [port, "a1"]));
    for (const port of FOUR) {
      // 口の残りは 5（30 - 25）。アカウントの残りは 0（100 - 100）
      assert.equal(hasRoom(25, { job: "implement" }, budget), true);
      assert.equal(hasRoom(25, { job: "implement" }, budget, 100), false);
      assert.notEqual(
        fireHoldUntil([port], { job: "implement" }, T0, { calls, budget, accounts }),
        null,
      );
    }
    // 全部の口を候補にしても待たせる。空くのは、アカウントの回数が 95 まで減る時刻（口の側はもう空いている）
    const until = fireHoldUntil(FOUR, { job: "implement" }, T0, { calls, budget, accounts });
    const all = [...calls.values()].flat().toSorted((a, b) => a - b);
    assert.equal(until, (all[4] ?? 0) + budget.windowMs);
    // リファインメントは、口の側（残り 5 ≤ 10）もアカウントの側も待つ。空くのは遅いほう: アカウントの側は 89 回まで
    // （古い 11 回。3 つめの時刻）、口の側は 19 回まで（古い 6 回。7 つめの時刻）減る時刻なので、口の側
    const refine = fireHoldUntil(FOUR, { job: "refine" }, T0, { calls, budget, accounts });
    assert.equal(refine, Math.max(all[10] ?? 0, times(25)[5] ?? 0) + budget.windowMs);
    assert.equal(refine, (times(25)[5] ?? 0) + budget.windowMs);
    // 口の側が先に空き、アカウントの側が遅いとき（アカウントの上限を小さくした）は、アカウントの側で空く
    const small = { ...budget, accountLimit: 60 };
    const late = fireHoldUntil(FOUR, { job: "refine" }, T0, { calls, budget: small, accounts });
    // 60 - 10 - 1 = 49 回まで: 古い 51 回が出る（13 番めの時刻）
    assert.equal(late, (all[50] ?? 0) + budget.windowMs);
    // 直し・レビューの起こし直しは待たせない
    assert.equal(fireHoldUntil(FOUR, { job: "fix" }, T0, { calls, budget, accounts }), null);
    // /state のアカウントの様子
    assert.deepEqual(fireAccountViews(calls, budget, T0, accounts), [
      {
        account: "a1",
        calls: 100,
        remaining: 0,
        holding: ["refine-priority", "refine-scope", "implement"],
      },
    ]);
  });

  it("アカウントの名前が違えば、数えが混ざらない", () => {
    const budget = DEFAULT_FIRE_BUDGET;
    const calls = quarter();
    // 2 つずつ別のアカウント: それぞれ 50 回（残り 50）。口の残り 5 で、実装は呼べる・リファインメントは待つ
    const accounts = new Map([
      ["login:dev-a", "a1"],
      ["login:dev-a#2", "a1"],
      ["login:dev-a#3", "a2"],
      ["default#2", "a2"],
    ]);
    for (const port of FOUR) {
      assert.equal(
        fireHoldUntil([port], { job: "implement" }, T0, { calls, budget, accounts }),
        null,
      );
    }
    assert.deepEqual(fireAccountViews(calls, budget, T0, accounts), [
      { account: "a1", calls: 50, remaining: 50, holding: [] },
      { account: "a2", calls: 50, remaining: 50, holding: [] },
    ]);
  });

  it("アカウントの名前の無い口・口が 1 つ・既定の設定（名前の無い今の登録）なら、今の動きと変わらない", () => {
    const budget = parseFireBudget({}).budget;
    const calls = quarter();
    const none = new Map<string, string>();
    // 名前が無ければ、4 つ × 25 回でも口ごとの 30 回だけで見る（実装は呼べる・リファインメントは待つ）
    assert.equal(
      fireHoldUntil(FOUR, { job: "implement" }, T0, { calls, budget, accounts: none }),
      null,
    );
    assert.equal(
      fireHoldUntil(FOUR, { job: "refine" }, T0, { calls, budget, accounts: none }),
      fireHoldUntil(FOUR, { job: "refine" }, T0, { calls, budget }),
    );
    assert.deepEqual(
      orderByRoom(FOUR, { job: "refine" }, T0, { calls, budget, accounts: none }),
      orderByRoom(FOUR, { job: "refine" }, T0, { calls, budget }),
    );
    assert.deepEqual(fireAccountViews(calls, budget, T0, none), []);
    assert.deepEqual(firePortViews(calls, budget, T0, none), firePortViews(calls, budget, T0));
    // 1 つの口だけ名前を持ち、ほかは名前無し: 名前の無い口は口ごとの数えだけ
    const one = new Map([["login:dev-a", "a1"]]);
    const single = new Map([["login:dev-a", times(25)]]);
    for (const job of ["refine", "implement", "fix"] as const) {
      assert.equal(
        fireHoldUntil(["login:dev-a"], { job }, T0, { calls: single, budget, accounts: one }),
        fireHoldUntil(["login:dev-a"], { job }, T0, { calls: single, budget }),
      );
    }
  });
});

describe("口の選び方（Issue #306）", () => {
  const PORTS = ["login:dev-a", "login:dev-a#2", "login:dev-a#3"];
  // 残り: 1 つめ 7・2 つめ 9・3 つめ 9（SMALL の limit は 10）
  const calls = new Map([
    ["login:dev-a", times(3)],
    ["login:dev-a#2", times(1)],
    ["login:dev-a#3", times(1)],
  ]);

  it("first は登録の順（呼べる口が先）。most-room は残りがいちばん多い口（同じなら登録の順）", () => {
    assert.deepEqual(
      orderByRoom(PORTS, { job: "refine" }, T0, { calls, budget: SMALL, order: "first" }),
      PORTS,
    );
    assert.deepEqual(
      orderByRoom(PORTS, { job: "refine" }, T0, { calls, budget: SMALL, order: "most-room" }),
      ["login:dev-a#2", "login:dev-a#3", "login:dev-a"],
    );
  });

  it("most-room は 429 で待っている口を選ばない（後ろに回す）。待ちが過ぎた口は待っていないと扱う", () => {
    const limited = new Map([["login:dev-a#2", T0 + 10 * MIN]]);
    assert.deepEqual(
      orderByRoom(PORTS, { job: "refine" }, T0, {
        calls,
        budget: SMALL,
        order: "most-room",
        limited,
      }),
      ["login:dev-a#3", "login:dev-a", "login:dev-a#2"],
    );
    const past = new Map([["login:dev-a#2", T0]]);
    assert.deepEqual(
      orderByRoom(PORTS, { job: "refine" }, T0, {
        calls,
        budget: SMALL,
        order: "most-room",
        limited: past,
      })[0],
      "login:dev-a#2",
    );
  });

  it("フォールバック（種類を分けない口）は、残りが多くても、指定した口が呼べるうちは後ろ。呼べなければ先に出す", () => {
    const own = ["login:dev-a/refine", "login:dev-a/refine#2", "login:dev-a"];
    const used = (first: number, second: number) =>
      new Map([
        ["login:dev-a/refine", times(first)],
        ["login:dev-a/refine#2", times(second)],
      ]);
    const order = (made: FireCalls, how: "first" | "most-room") =>
      orderByRoom(own, { job: "refine" }, T0, { calls: made, budget: SMALL, order: how });
    assert.deepEqual(order(used(2, 1), "first"), own);
    assert.deepEqual(order(used(2, 1), "most-room"), [
      "login:dev-a/refine#2",
      "login:dev-a/refine",
      "login:dev-a",
    ]);
    const full = used(SMALL.limit, SMALL.limit);
    assert.equal(order(full, "first")[0], "login:dev-a");
    assert.equal(order(full, "most-room")[0], "login:dev-a");
    // ほかの種類の口を書いていない人の口は、フォールバックと扱わない
    assert.equal(isFallbackPort("login:dev-a", ["login:dev-a", "login:dev-a#2"]), false);
  });

  it("残りはアカウントの残りも含める（most-room は、アカウントの残りの多い口を先に）", () => {
    const accounts = new Map([
      ["login:dev-a#2", "a1"],
      ["login:dev-a#3", "a2"],
    ]);
    // a1 は ほかの口（a1 の名前の default#2）で 8 回呼んでいて、合わせて 9 回（残り 6）。a2 は 1 回（残り 14）
    const more = new Map([...calls, ["default#2", times(8)]]);
    const withA1 = new Map([...accounts, ["default#2", "a1"]]);
    assert.deepEqual(
      orderByRoom(PORTS, { job: "implement" }, T0, {
        calls: more,
        budget: SMALL,
        accounts: withA1,
        order: "most-room",
      }),
      ["login:dev-a#3", "login:dev-a", "login:dev-a#2"],
    );
    // first は、呼べる口が先（どれも呼べるので登録の順のまま）
    assert.deepEqual(
      orderByRoom(PORTS, { job: "implement" }, T0, {
        calls: more,
        budget: SMALL,
        accounts: withA1,
        order: "first",
      }),
      PORTS,
    );
  });

  it("FIRE_PORT_ORDER: 無ければ first・知っている値はその方法・知らない値は first にして理由を残す", () => {
    assert.deepEqual(parseFirePortOrder(undefined), { order: "first", problems: [] });
    assert.deepEqual(parseFirePortOrder(" "), { order: "first", problems: [] });
    assert.deepEqual(parseFirePortOrder("most-room"), { order: "most-room", problems: [] });
    assert.deepEqual(parseFirePortOrder("rotate"), { order: "rotate", problems: [] });
    assert.deepEqual(parseFirePortOrder("random"), {
      order: "first",
      problems: ["FIRE_PORT_ORDER が合いません"],
    });
    // 表に無い名前（Object の持ち物の名前を含む）は知らない値
    assert.equal(parseFirePortOrder("toString").order, "first");
    assert.deepEqual(Object.keys(FIRE_PORT_ORDERS), ["first", "most-room", "rotate"]);
  });
});

describe("アカウントごとに交互に使う（rotate。Issue #1928）", () => {
  const PORTS = ["login:dev-a", "login:dev-a#2", "login:dev-a#3"];
  const rotate = (
    ports: readonly string[],
    extra: Omit<Parameters<typeof orderByRoom>[3], "budget" | "order" | "calls"> & {
      calls?: FireCalls;
    },
  ) =>
    orderByRoom(ports, { job: "implement" }, T0, {
      calls: new Map(),
      budget: SMALL,
      ...extra,
      order: "rotate",
    });

  it("最後に使ったのが古い順。使っていない口は最も古く、同じなら登録の順", () => {
    assert.deepEqual(rotate(PORTS, {}), PORTS);
    const used = new Map([
      ["login:dev-a", 5],
      ["login:dev-a#2", 3],
    ]);
    assert.deepEqual(rotate(PORTS, { used }), ["login:dev-a#3", "login:dev-a#2", "login:dev-a"]);
  });

  it("同じアカウントの口は、どれを使っても使ったと数える（名前の無い口は 1 つずつ）", () => {
    const accounts = new Map([
      ["login:dev-a", "a1"],
      ["login:dev-a#2", "a1"],
    ]);
    const used = new Map([
      ["login:dev-a", 2],
      ["login:dev-a#3", 1],
    ]);
    assert.deepEqual(rotate(PORTS, { used, accounts }), [
      "login:dev-a#3",
      "login:dev-a",
      "login:dev-a#2",
    ]);
    assert.deepEqual(rotate(PORTS, { used })[0], "login:dev-a#2");
  });

  it("残りの少ない口は後ろ・フォールバックは指定した口の後。残りのあるフォールバックは、残りの少ない指定した口より先", () => {
    const own = ["login:dev-a/implement", "login:dev-a/implement#2", "login:dev-a"];
    const used = new Map([
      ["login:dev-a/implement", 2],
      ["login:dev-a/implement#2", 1],
    ]);
    assert.deepEqual(rotate(own, { used }), [
      "login:dev-a/implement#2",
      "login:dev-a/implement",
      "login:dev-a",
    ]);
    const low = (...ports: string[]) => new Map(ports.map((port) => [port, times(8)]));
    assert.deepEqual(rotate(own, { used, calls: low("login:dev-a/implement#2") }), [
      "login:dev-a/implement",
      "login:dev-a",
      "login:dev-a/implement#2",
    ]);
    const both = low("login:dev-a/implement", "login:dev-a/implement#2");
    assert.deepEqual(rotate(own, { used, calls: both }), [
      "login:dev-a",
      "login:dev-a/implement#2",
      "login:dev-a/implement",
    ]);
  });

  it("この依頼でやり直す口は先頭。2 つあれば、使った順によらず登録の順（間を空けずに行き来しない）", () => {
    const used = new Map([
      ["login:dev-a", 2],
      ["login:dev-a#2", 3],
    ]);
    assert.deepEqual(rotate(PORTS, { used, retrying: new Set(["login:dev-a#2"]) }), [
      "login:dev-a#2",
      "login:dev-a#3",
      "login:dev-a",
    ]);
    const two = new Set(["login:dev-a", "login:dev-a#2"]);
    for (const n of [1, 4]) {
      const next = new Map([...used, ["login:dev-a", n]]);
      assert.deepEqual(rotate(PORTS, { used: next, retrying: two }), PORTS);
    }
  });

  it("やり直すフォールバックは、残りのある指定した口より後・残りの少ない指定した口とほかのフォールバックより先", () => {
    const own = ["login:dev-a/implement", "login:dev-a", "login:dev-a#2"];
    const retrying = new Set(["login:dev-a#2"]);
    assert.deepEqual(rotate(own, { retrying }), [
      "login:dev-a/implement",
      "login:dev-a#2",
      "login:dev-a",
    ]);
    const calls = new Map([["login:dev-a/implement", times(8)]]);
    assert.deepEqual(rotate(own, { retrying, calls }), [
      "login:dev-a#2",
      "login:dev-a",
      "login:dev-a/implement",
    ]);
  });

  it("first と most-room は、最後に使った順とやり直す口を見ない", () => {
    const seen = { used: new Map([["login:dev-a", 9]]), retrying: new Set(["login:dev-a#3"]) };
    for (const order of ["first", "most-room"] as const) {
      const use = { calls: new Map([["login:dev-a", times(3)]]), budget: SMALL, order };
      assert.deepEqual(
        orderByRoom(PORTS, { job: "implement" }, T0, { ...use, ...seen }),
        orderByRoom(PORTS, { job: "implement" }, T0, use),
      );
    }
  });
});
