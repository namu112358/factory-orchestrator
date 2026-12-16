import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { AI_DEADLINE_MS, START_DEADLINE_MS } from "../../src/core/rules.ts";
import type { Action, TurnEvent } from "../../src/core/types.ts";
import { DIRECTOR_NAME, isShadow, RETRY_MS, type Director } from "../../src/director.ts";
import { toStored } from "../../src/core/phase.ts";

const MIN = 60_000;
let seq = 0;

/** テストごとに別の指揮を使う（関門の枠を、ほかのテストと分ける） */
const newDirector = () => env.DIRECTOR.getByName(`test-${Date.now()}-${++seq}`);
type Stub = ReturnType<typeof newDirector>;

/** 指揮の中を差し替える（protected・private のメソッドと env） */
type Patchable = {
  now: () => number;
  flush: () => Promise<void>;
  dispatch: (actions: Action[]) => Promise<void>;
  env: Env;
};
const patch = (stub: Stub, change: (instance: Patchable) => void) =>
  runInDurableObject(stub, (instance: Director) => change(instance as unknown as Patchable));

/** 指揮の時計を t に合わせる。アラームが勝手に動かないよう、t は今より後にする */
const setClock = (stub: Stub, t: number) =>
  patch(stub, (instance) => {
    instance.now = () => t;
  });
const alarmAt = (stub: Stub) =>
  runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());

let deliverySeq = 0;
const send = (stub: Stub, issue: number, event: TurnEvent, deliveryId?: string) =>
  stub.receive({ deliveryId: deliveryId ?? `d-${Date.now()}-${++deliverySeq}`, issue, event });
const stateOf = async (stub: Stub, issue: number) => {
  const state = (await stub.snapshot()).find((s) => s.issue === issue);
  return state && toStored(state);
};

const transitions = async (issue: number) =>
  (
    await env.DB.prepare(
      "SELECT from_turn, to_turn, reason, run FROM turn_transitions WHERE issue = ? ORDER BY at, rowid",
    )
      .bind(issue)
      .all()
  ).results;
const actions = async (issue: number) =>
  (
    await env.DB.prepare(
      `SELECT type, run, job, label_add, label_remove, shadow, reason
       FROM director_actions WHERE issue = ? ORDER BY at, rowid`,
    )
      .bind(issue)
      .all()
  ).results;

describe("指揮: 出来事で番を移す", () => {
  it("出来事の並びで番が移り、移りとするはずだったことを D1 に残す", async () => {
    const stub = newDirector();
    const t = Date.now();
    await setClock(stub, t);

    expect(await send(stub, 1001, { type: "ready", at: t })).toEqual({
      duplicate: false,
      accepted: true,
    });
    expect(await stateOf(stub, 1001), "関門を通って AI の番").toMatchObject({
      turn: "ai",
      run: 1,
      claimed: false,
      deadline: t + START_DEADLINE_MS,
    });
    await send(stub, 1001, { type: "claim", run: 1, at: t + MIN });
    await send(stub, 1001, { type: "pr-opened", at: t + 2 * MIN });

    expect(await stateOf(stub, 1001), "外の番").toMatchObject({ turn: "outside", run: 1 });
    expect(await transitions(1001)).toEqual([
      { from_turn: "human", to_turn: "waiting", reason: "ready", run: 0 },
      { from_turn: "waiting", to_turn: "ai", reason: "gate", run: 1 },
      { from_turn: "ai", to_turn: "outside", reason: "pr-opened", run: 1 },
    ]);
    expect(await actions(1001), "影なので shadow = 1").toEqual([
      {
        type: "fire",
        run: 1,
        job: "implement",
        label_add: null,
        label_remove: null,
        shadow: 1,
        reason: "gate",
      },
      {
        type: "label",
        run: null,
        job: null,
        label_add: '["status:in-progress"]',
        label_remove:
          '["status:ready","needs:answer","needs:help","refine","refine:auto","status:blocked-question","status:needs-human"]',
        shadow: 1,
        reason: "claim",
      },
    ]);
  });

  it("同じ配送の ID を 2 回受けても、2 回めは状態も記録も変えない", async () => {
    const stub = newDirector();
    const t = Date.now();
    await send(stub, 1002, { type: "ready", at: t }, "same-delivery");
    const before = await stub.snapshot();
    const recorded = await transitions(1002);

    expect(await send(stub, 1002, { type: "ready", at: t + MIN }, "same-delivery")).toEqual({
      duplicate: true,
      accepted: false,
    });
    expect(await stub.snapshot(), "状態が同じ").toEqual(before);
    expect(await transitions(1002), "移りが増えない").toEqual(recorded);
  });

  it("生存の知らせで AI の番の期限を延ばし、アラームをいちばん近い期限に掛け直す", async () => {
    const stub = newDirector();
    const t = Date.now();
    await setClock(stub, t);
    await send(stub, 1003, { type: "ready", at: t });
    expect(await alarmAt(stub), "着手までの期限").toBe(t + START_DEADLINE_MS);

    await send(stub, 1003, { type: "claim", run: 1, at: t });
    expect(await alarmAt(stub), "回を取った後の期限").toBe(t + AI_DEADLINE_MS);

    await send(stub, 1003, { type: "heartbeat", run: 1, at: t + 60 * MIN });
    expect((await stateOf(stub, 1003))?.deadline, "知らせの時刻から延びる").toBe(
      t + 60 * MIN + AI_DEADLINE_MS,
    );
    expect(await alarmAt(stub)).toBe(t + 60 * MIN + AI_DEADLINE_MS);

    await send(stub, 1003, { type: "heartbeat", run: 0, at: t + 90 * MIN });
    expect((await stateOf(stub, 1003))?.deadline, "違う回の知らせでは延びない").toBe(
      t + 60 * MIN + AI_DEADLINE_MS,
    );
  });
});

describe("指揮: アラーム", () => {
  it("期限切れの 1 回めは出し直し、2 回めは人の番にする", async () => {
    const stub = newDirector();
    const t = Date.now();
    await setClock(stub, t);
    await send(stub, 1011, { type: "ready", at: t });

    const t1 = t + START_DEADLINE_MS + MIN;
    await setClock(stub, t1);
    expect(await runDurableObjectAlarm(stub), "アラームが動いた").toBe(true);
    expect(await stateOf(stub, 1011), "出し直し").toMatchObject({
      turn: "ai",
      run: 2,
      expired: 1,
      deadline: t1 + START_DEADLINE_MS,
    });
    expect(await alarmAt(stub), "次の期限に掛け直す").toBe(t1 + START_DEADLINE_MS);

    const t2 = t1 + START_DEADLINE_MS + MIN;
    await setClock(stub, t2);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stateOf(stub, 1011), "人の番").toMatchObject({
      turn: "human",
      run: 2,
      expired: 2,
      deadline: null,
    });
    expect(await alarmAt(stub), "期限が無いのでアラームを外す").toBeNull();

    expect(await transitions(1011)).toEqual([
      { from_turn: "human", to_turn: "waiting", reason: "ready", run: 0 },
      { from_turn: "waiting", to_turn: "ai", reason: "gate", run: 1 },
      { from_turn: "ai", to_turn: "ai", reason: "expire", run: 2 },
      { from_turn: "ai", to_turn: "human", reason: "expire", run: 2 },
    ]);
    const recorded = await actions(1011);
    expect(recorded.map((a) => [a.type, a.run, a.job, a.label_add, a.reason])).toEqual([
      ["fire", 1, "implement", null, "gate"],
      ["fire", 2, "implement", null, "expire"],
      ["label", null, null, '["needs:help"]', "expire"],
    ]);
  });

  it("期限がまだ来ていなければ、アラームが動いても何も変えない", async () => {
    const stub = newDirector();
    const t = Date.now();
    await setClock(stub, t);
    await send(stub, 1012, { type: "ready", at: t });
    const before = await stub.snapshot();

    await setClock(stub, t + MIN);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.snapshot()).toEqual(before);
    expect(await alarmAt(stub)).toBe(t + START_DEADLINE_MS);
  });

  it("アラームの処理が例外を出しても、次のアラームを掛け、記録は後で書く", async () => {
    const stub = newDirector();
    const t = Date.now();
    await setClock(stub, t);
    await send(stub, 1013, { type: "ready", at: t });

    const t1 = t + START_DEADLINE_MS + MIN;
    await patch(stub, (instance) => {
      instance.now = () => t1;
      instance.flush = async () => {
        throw new Error("D1 に書けない（テストで起こす）");
      };
    });
    expect(await runDurableObjectAlarm(stub), "アラームが動いた").toBe(true);
    expect(await alarmAt(stub), "失敗しても次のアラームが掛かる").toBe(t1 + RETRY_MS);
    expect(await transitions(1013), "まだ D1 に書けていない").toHaveLength(2);

    // 直った後のアラームで、溜めておいた記録を書く
    await patch(stub, (instance) => {
      delete (instance as Partial<Patchable>).flush;
      instance.now = () => t1 + RETRY_MS;
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await transitions(1013)).at(-1), "期限切れの移りが書かれる").toEqual({
      from_turn: "ai",
      to_turn: "ai",
      reason: "expire",
      run: 2,
    });
    expect(await alarmAt(stub), "記録が書けたら、期限に戻す").toBe(t1 + START_DEADLINE_MS);
  });

  it("出来事を受けたときに D1 に書けなくても、出来事は受け、記録は残してアラームを近くに掛ける", async () => {
    const stub = newDirector();
    const t = Date.now();
    await patch(stub, (instance) => {
      instance.now = () => t;
      instance.flush = async () => {
        throw new Error("D1 に書けない（テストで起こす）");
      };
    });
    expect(await send(stub, 1014, { type: "ready", at: t })).toEqual({
      duplicate: false,
      accepted: true,
    });
    expect((await stateOf(stub, 1014))?.turn).toBe("ai");
    expect(await alarmAt(stub), "記録を書き直すアラーム").toBe(t + RETRY_MS);
    expect(await transitions(1014)).toHaveLength(0);
  });
});

describe("指揮: 関門", () => {
  it("上限 3 を超えない。待ちが 2 つあっても、空きが 1 つなら、待ち始めの早い 1 つだけを通す", async () => {
    const stub = newDirector();
    const t = Date.now();
    await setClock(stub, t);
    const occupied = async () =>
      (await stub.snapshot()).filter((s) => s.turn === "ai" || s.turn === "outside").length;

    for (const issue of [1021, 1022, 1023]) await send(stub, issue, { type: "ready", at: t });
    expect(await occupied(), "3 つが AI の番").toBe(3);
    await send(stub, 1024, { type: "ready", at: t + MIN });
    await send(stub, 1025, { type: "ready", at: t + 2 * MIN });
    expect((await stateOf(stub, 1024))?.turn, "枠が無いので待ち").toBe("waiting");
    expect((await stateOf(stub, 1025))?.turn, "枠が無いので待ち").toBe("waiting");

    // 1 つ終わり、空きが 1 つになる。待ちの 2 つが着手できる状態でも、通るのは 1 つだけ
    await send(stub, 1021, { type: "closed", at: t + 3 * MIN });
    expect(await occupied(), "上限を超えない").toBe(3);
    expect((await stateOf(stub, 1024))?.turn, "先に待った方が通る").toBe("ai");
    expect((await stateOf(stub, 1025))?.turn, "もう 1 つは待ちのまま").toBe("waiting");

    // アラームでも関門を回す: 1023・1024 は回を取って期限が先に延び、1022 だけが期限切れを 2 回して人の番になると、1025 が通る
    await send(stub, 1023, { type: "claim", run: 1, at: t });
    await send(stub, 1024, { type: "claim", run: 1, at: t + 3 * MIN });
    for (const n of [1, 2]) {
      const now = t + n * (START_DEADLINE_MS + 5 * MIN);
      await setClock(stub, now);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await occupied(), `アラーム ${n} 回めの後も上限を超えない`).toBeLessThanOrEqual(3);
    }
    expect((await stateOf(stub, 1022))?.turn).toBe("human");
    expect((await stateOf(stub, 1025))?.turn, "アラームの関門で通る").toBe("ai");
    expect(await occupied()).toBe(3);
  });
});

describe("指揮: 影", () => {
  it("設定の値が live のときだけ影でない", () => {
    expect(isShadow("shadow")).toBe(true);
    expect(isShadow(undefined)).toBe(true);
    expect(isShadow("")).toBe(true);
    expect(isShadow("LIVE")).toBe(true);
    expect(isShadow("live")).toBe(false);
    expect(isShadow(env.DIRECTOR_MODE), "既定は影").toBe(true);
  });

  it("影でないときは、することを送る口に渡し、shadow = 0 で残す", async () => {
    const stub = newDirector();
    const t = Date.now();
    const sent: Action[][] = [];
    await patch(stub, (instance) => {
      instance.now = () => t;
      instance.env = { ...instance.env, DIRECTOR_MODE: "live" } as unknown as Env;
      instance.dispatch = async (a) => {
        sent.push(a);
      };
    });
    await send(stub, 1031, { type: "ready", at: t });

    expect(sent, "送る口に渡した").toEqual([
      [{ type: "fire", issue: 1031, run: 1, job: "implement" }],
    ]);
    expect((await actions(1031)).map((a) => a.shadow)).toEqual([0]);
  });
});

describe("GET /state", () => {
  const getState = (key: string | null) =>
    exports.default.fetch("https://worker.example/state", {
      headers: key === null ? {} : { authorization: `Bearer ${key}` },
    });

  it("読むだけの鍵が合えば、Issue ごとの番・期限・回の番号を返す", async () => {
    const t = Date.now();
    await env.DIRECTOR.getByName(DIRECTOR_NAME).receive({
      deliveryId: `state-${t}`,
      issue: 1041,
      event: { type: "ready", at: t },
    });

    const response = await getState(env.STATE_READ_KEY);
    expect(response.status).toBe(200);
    const body = await response.json<{ issues: Record<string, unknown>[] }>();
    const issue = body.issues.find((s) => s.issue === 1041);
    expect(issue).toMatchObject({ turn: "ai", run: 1, expired: 0, claimed: false });
    expect(typeof issue?.deadline, "期限がある").toBe("number");
  });

  it("鍵が合わない・無いときは 401", async () => {
    for (const key of ["wrong-key", "", env.SIGNAL_KEY, null]) {
      const response = await getState(key);
      expect(response.status, `鍵 ${key} で 401`).toBe(401);
    }
  });

  it("鍵が置かれていないときは、どの鍵でも 401", async () => {
    const { handleState } = await import("../../src/state.ts");
    const response = await handleState(
      new Request("https://worker.example/state", { headers: { authorization: "Bearer " } }),
      { ...env, STATE_READ_KEY: "" },
    );
    expect(response.status).toBe(401);
  });
});
