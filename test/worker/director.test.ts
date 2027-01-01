/**
 * オーケストレーター（src/director/director.ts）の、決め方に依らない性質。重複の捨て方・アラームの掛け直し・D1 に書けないとき・影・GET /state。
 * 決め方（今の姿を読んで決める形）の場面は test/worker/plan-engine.test.ts で確かめる。
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isShadow } from "../../src/director/contract.ts";
import { RETRY_MS, type Director } from "../../src/director/director.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import type { TurnEvent } from "../../src/flow/core/types.ts";
import { handleState } from "../../src/telemetry/state.ts";
import { Factory } from "./support/factory.ts";
import { GO, label, start } from "./support/plan-flow.ts";
import { clearRecords, count, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** オーケストレーターの中を差し替える（private の flush） */
type Patchable = { flush?: () => Promise<void> };
const patch = (f: Factory, change: (instance: Patchable) => void) =>
  runInDurableObject(f.stub, (instance: Director) => change(instance as unknown as Patchable));

const reviews = (issue: number) =>
  count("SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'", issue);
const actions = (issue: number) =>
  rows<{ type: string; run: number | null; job: string | null; shadow: number }>(
    "SELECT type, run, job, shadow FROM director_actions WHERE issue = ? ORDER BY at, rowid",
    issue,
  );

describe("オーケストレーター: 出来事を受ける", () => {
  it("同じ配送の ID を 2 回受けても、2 回めは見直しの合図にせず、状態も記録も変えない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(1002, new Set(GO));
    const ready = (): TurnEvent => ({ type: "ready", at: f.now });

    expect(
      await f.stub.receive({ deliveryId: "same-delivery", issue: 1002, event: ready() }),
    ).toEqual({ duplicate: false, accepted: true });
    await f.settle();
    expect(f.fire.fired, "1 回めの合図で起動した").toBe(1);
    const before = await f.stub.planSnapshot();
    const recorded = { reviews: await reviews(1002), actions: await actions(1002) };

    expect(
      await f.stub.receive({ deliveryId: "same-delivery", issue: 1002, event: ready() }),
    ).toEqual({ duplicate: true, accepted: false });
    await f.settle();
    expect(await f.stub.planSnapshot(), "見直さないので答えが同じ").toEqual(before);
    expect(await reviews(1002), "見直しの記録が増えない").toBe(recorded.reviews);
    expect(await actions(1002), "することの記録が増えない").toEqual(recorded.actions);
    expect(f.fire.fired, "起動は 1 回のまま").toBe(1);
  });

  it("出来事を受けたときに D1 に書けなくても、出来事は受けて見直し、記録は残して近くのアラームで書き直す", async () => {
    const f = await Factory.create("live");
    f.directorDbDown = true;
    f.github.labels.set(1014, new Set(GO));

    expect(
      await f.stub.receive({
        deliveryId: "db-down",
        issue: 1014,
        event: { type: "ready", at: f.now },
      }),
    ).toEqual({ duplicate: false, accepted: true });
    await f.settle();
    expect(f.fire.fired, "送るのは D1 より先なので、起動は出る").toBe(1);
    expect(await f.planOf(1014)).toMatchObject({ phase: "implement-wait", run: 1 });
    expect(await reviews(1014), "まだ D1 に書けていない").toBe(0);
    expect(await actions(1014)).toEqual([]);
    const alarm = await f.alarmAt();
    expect(alarm, "記録を書き直すアラームが掛かる").not.toBeNull();
    expect(alarm as number, "RETRY_MS 後より遅くしない").toBeLessThanOrEqual(f.now + RETRY_MS);

    f.directorDbDown = false;
    await f.advance(RETRY_MS);
    expect(await reviews(1014), "溜めておいた見直しの記録が書かれる").toBeGreaterThan(0);
    // D1 が戻った後の読み直しで、ラベルの写しの記録が足されることがある。起動の記録だけを数える
    const fires = (await actions(1014)).filter((a) => a.type === "fire");
    expect(fires, "起動の記録は 1 回だけ").toEqual([
      { type: "fire", run: 1, job: "implement", shadow: 0 },
    ]);
    expect(f.fire.fired, "書き直しで送り直さない").toBe(1);
  });
});

describe("オーケストレーター: アラーム", () => {
  it("アラームの処理が例外を出しても、次のアラームを RETRY_MS 後に掛け、記録は後で書く", async () => {
    const f = await Factory.create("live");
    await label(f, 1013, GO);
    const due = await f.alarmAt();
    expect(due, "合図で見直しのアラームが掛かる").not.toBeNull();

    vi.setSystemTime(due as number);
    await patch(f, (instance) => {
      instance.flush = () => Promise.reject(new Error("D1 に書けない（テストで起こす）"));
    });
    expect(await runDurableObjectAlarm(f.stub), "アラームが動いた").toBe(true);
    expect(await f.alarmAt(), "失敗しても次のアラームが掛かる").toBe((due as number) + RETRY_MS);
    expect(await f.planOf(1013), "見直しは済んでいる").toMatchObject({ phase: "implement-wait" });
    expect(await reviews(1013), "まだ D1 に書けていない").toBe(0);
    expect(f.fireQueue, "まだ送れていない").toHaveLength(0);

    // 直った後のアラームで、溜めておいた記録を書き、することを送る
    await patch(f, (instance) => {
      delete instance.flush;
    });
    expect(await f.advanceTo((due as number) + RETRY_MS), "アラームが鳴った").toBeGreaterThan(0);
    expect(await reviews(1013)).toBe(1);
    expect(await actions(1013)).toEqual([{ type: "fire", run: 1, job: "implement", shadow: 0 }]);
    expect(f.fireQueue, "することを送った").toHaveLength(1);
    expect(
      (await f.alarmAt()) ?? Infinity,
      "記録が書けたら、RETRY_MS ごとに詰めて回さず、先の見直しの時刻に戻す",
    ).toBeGreaterThan((due as number) + 2 * RETRY_MS);
  });
});

describe("オーケストレーター: 影", () => {
  it("設定の値が live のときだけ影でない", () => {
    expect(isShadow("shadow")).toBe(true);
    expect(isShadow(undefined)).toBe(true);
    expect(isShadow("")).toBe(true);
    expect(isShadow("LIVE")).toBe(true);
    expect(isShadow("live")).toBe(false);
    expect(isShadow(env.DIRECTOR_MODE), "既定は影").toBe(true);
  });

  it("影でないときは、することを送る口に渡し、shadow = 0 で残す", async () => {
    const f = await Factory.create("live");
    await label(f, 1031, GO);
    await f.advance(2_000);

    expect(f.dispatchSizes, "送る口に 1 回渡した").toEqual([1]);
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 1031, run: 1, job: "implement" }]);
    expect(await actions(1031)).toEqual([{ type: "fire", run: 1, job: "implement", shadow: 0 }]);
  });

  it("影のときは、送る口に渡さず、shadow = 1 で残す", async () => {
    const f = await Factory.create("shadow");
    await label(f, 1032, GO);
    await f.settle();

    expect(f.dispatchSizes, "送る口に渡さない").toEqual([]);
    expect(f.fire.fired).toBe(0);
    const recorded = await actions(1032);
    expect(recorded.length, "頼むはずだった起動は残す").toBeGreaterThan(0);
    expect(recorded[0]).toEqual({ type: "fire", run: 1, job: "implement", shadow: 1 });
    expect(
      recorded.every((a) => a.shadow === 1),
      "みな影の印",
    ).toBe(true);
  });
});

describe("オーケストレーター: 送り待ちの印", () => {
  /** flush を止めて、積んだときの印を読む */
  const queued = async (f: Factory) =>
    (
      await runInDurableObject(f.stub, (_instance, state) =>
        state.storage.sql
          .exec<{ record: string; dispatched: number | null }>(
            "SELECT record, dispatched FROM outbox ORDER BY seq",
          )
          .toArray(),
      )
    ).map((r) => ({
      kind: (JSON.parse(r.record) as { kind: string }).kind,
      dispatched: r.dispatched,
    }));
  const hold = (f: Factory) =>
    patch(f, (instance) => {
      instance.flush = () => Promise.resolve();
    });

  it("影でない「すること」だけを、まだ決めていない（NULL）で積む。ほかの記録は、積むときに送らない印（0）を付ける", async () => {
    const f = await Factory.create("live");
    await hold(f);
    await label(f, 1035, GO);
    await f.advance(2_000);

    const records = await queued(f);
    expect(records.filter((r) => r.kind === "action").length).toBeGreaterThan(0);
    expect(records.filter((r) => r.kind !== "action").length).toBeGreaterThan(0);
    for (const r of records)
      expect(r).toEqual({ kind: r.kind, dispatched: r.kind === "action" ? null : 0 });
  });

  it("影のときは、「すること」も積むときに送らない印（0）を付ける", async () => {
    const f = await Factory.create("shadow");
    await hold(f);
    await label(f, 1036, GO);
    await f.advance(2_000);

    const records = await queued(f);
    expect(records.filter((r) => r.kind === "action").length).toBeGreaterThan(0);
    expect(records.every((r) => r.dispatched === 0)).toBe(true);
  });
});

describe("GET /state", () => {
  const getState = (key: string | null) =>
    exports.default.fetch("https://worker.example/state", {
      headers: key === null ? {} : { authorization: `Bearer ${key}` },
    });

  it("読むだけの鍵が合えば、plan（Issue ごとの見直しの答え）・ports（上限で待っている口）・firePorts（口ごとの起動の回数）・d1（D1 に書けているか）・sqlUsage（今日の読み書きの行）・d1Writes（D1 全体の今日の書き込みの見積もり）を返す", async () => {
    const response = await getState(env.STATE_READ_KEY);
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect(Object.keys(body)).toEqual([
      "plan",
      "ports",
      "accountRests",
      "firePorts",
      "fireAccounts",
      "firePortOrder",
      "d1",
      "sqlUsage",
      "catchUp",
      "axiom",
      "claimAuth",
      "afk",
      "d1Writes",
      "repositories",
      "missingEnv",
      "unavailable",
    ]);
    expect(Object.keys(body.d1Writes as object).sort(byCodeUnit)).toEqual(
      ["limit", "ratio", "rows", "since", "tables", "uncounted", "writes"].sort(byCodeUnit),
    );
    expect(body.unavailable, "オーケストレーターに関数が揃っていれば空（Issue #272）").toEqual([]);
    // Axiom の設定が無いテストの env では、流していない
    expect(body.axiom).toMatchObject({ enabled: false });
    expect(Array.isArray(body.plan)).toBe(true);
    expect(Array.isArray(body.ports)).toBe(true);
    expect(Array.isArray(body.firePorts)).toBe(true);
    expect(Object.keys(body.d1 as object).sort(byCodeUnit)).toEqual(
      [
        "dead",
        "error",
        "failing",
        "pending",
        "since",
        "undispatched",
        // 書き戻しのペース
        "writtenThisHour",
        "rowsPerHour",
        "drainEndsAt",
        // 溜め置きの上限と、捨てた細かい記録の数
        "outboxLimit",
        "dropped",
      ].sort(byCodeUnit),
    );
  });

  it("Issue ごとに、状態の名前・待ち・仕事・動いている回・番・見直した時刻と labelGaveUp を返す", async () => {
    const f = await Factory.create("live");
    await start(f, 1041);

    const response = await handleState(
      new Request("https://worker.example/state", {
        headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
      }),
      f.workerEnv(),
    );
    expect(response.status).toBe(200);
    const body = await response.json<{
      plan: Record<string, unknown>[];
      firePorts: Record<string, unknown>[];
    }>();
    // 起動の口ごとの、この 1 時間に呼んだ回数と、絞っているか
    expect(body.firePorts).toEqual([{ port: "default", calls: 1, remaining: 29, holding: [] }]);
    const issue = body.plan.find((s) => s.issue === 1041);
    expect(issue).toMatchObject({
      phase: "implementing",
      wait: null,
      job: null,
      run: 1,
      turn: "ai",
      labelGaveUp: null,
      // 上限（429）で待っていない
      fireWait: null,
    });
    expect(typeof issue?.reviewedAt, "見直した時刻がある").toBe("number");
    expect(
      body.plan.map(({ fireWait: _fireWait, ...row }) => row),
      "fireWait のほかは、オーケストレーターの planSnapshot と同じ",
    ).toEqual(JSON.parse(JSON.stringify(await f.stub.planSnapshot())));
  });

  it("鍵が合わない・無いときは 401", async () => {
    for (const key of ["wrong-key", "", env.SIGNAL_KEY, null]) {
      const response = await getState(key);
      expect(response.status, `鍵 ${key} で 401`).toBe(401);
    }
  });

  it("鍵が置かれていないときは、どの鍵でも 401", async () => {
    const response = await handleState(
      new Request("https://worker.example/state", { headers: { authorization: "Bearer " } }),
      { ...env, STATE_READ_KEY: "" },
    );
    expect(response.status).toBe(401);
  });
});
