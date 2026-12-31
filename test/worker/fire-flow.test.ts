/**
 * 起動を始めてよいかの決め方と、`/fire` を呼んだ結果の受け方のうち、キューの受け手を通すと作りにくい場合
 * （借りの間の 2 通め・アラームより先に届いた依頼・口の名前を添えない古い受け手の結果）。オーケストレーターの口を直に呼ぶ。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FireResult } from "../../src/director/contract.ts";
import { backoffSeconds, type FireRequest } from "../../src/dispatch/core/dispatch.ts";
import { FIRE_LEASE_MS } from "../../src/dispatch/fire-store.ts";
import { MAX_FIRE_WAIT_MS } from "../../src/flow/core/rules.ts";
import { Factory, PLAN_COALESCE_MS } from "./support/factory.ts";
import { GO, label } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type Begun = { f: Factory; request: FireRequest; begunAt: number };

/** 起動の依頼を 1 つ積み、受け手が始めたところ（借りを取った）まで */
async function begun(issue: number): Promise<Begun> {
  const f = await Factory.create("live");
  await label(f, issue, GO);
  await f.advance(PLAN_COALESCE_MS);
  const request = { issue, run: 1, job: "implement" as const };
  expect(f.fireQueue.map((m) => m.body)).toEqual([request]);
  expect(await f.stub.beginFire(request)).toMatchObject({ go: true, port: "default" });
  return { f, request, begunAt: f.now };
}

const fireRow = (f: Factory) =>
  runInDurableObject(f.stub, (_instance, s) =>
    s.storage.sql
      .exec("SELECT status, lease_until, failures, rate_limited, wait_port FROM fires")
      .one(),
  );

const limitedPorts = (f: Factory) =>
  runInDurableObject(f.stub, (_instance, s) =>
    s.storage.sql.exec("SELECT port, limited_until FROM fire_ports").toArray(),
  );

const failure = (
  f: Factory,
  kind: { kind: "rate-limited"; delaySeconds: number } | { kind: "error"; retryable: boolean },
): FireResult => ({ ...kind, calledAt: f.now, httpStatus: null });

describe("起動を始める（beginFire）", () => {
  it("借りの間に同じ依頼をもう一度始めると busy と、切り上げた残りの秒を返す", async () => {
    const { f, request, begunAt } = await begun(14001);
    vi.setSystemTime(begunAt + 500);
    expect(await f.stub.beginFire(request)).toEqual({
      go: false,
      reason: "busy",
      retryAfterSeconds: FIRE_LEASE_MS / 1000,
    });
    vi.setSystemTime(begunAt + FIRE_LEASE_MS - 1);
    expect(await f.stub.beginFire(request)).toEqual({
      go: false,
      reason: "busy",
      retryAfterSeconds: 1,
    });
    expect(await fireRow(f), "借りの終わりは延びない").toMatchObject({
      lease_until: begunAt + FIRE_LEASE_MS,
    });
  });

  it("借りの終わりちょうどに同じ依頼が届くと、待たせずに始めて借りを取り直す", async () => {
    const { f, request, begunAt } = await begun(14003);
    vi.setSystemTime(begunAt + FIRE_LEASE_MS);
    expect(await f.stub.beginFire(request)).toMatchObject({ go: true, port: "default" });
    expect(await fireRow(f)).toMatchObject({
      status: "pending",
      lease_until: begunAt + 2 * FIRE_LEASE_MS,
    });
  });

  it("待つ終わりの時刻が無い pending の行は、待たせずに始める", async () => {
    const { f, request, begunAt } = await begun(14004);
    // 今のコードは pending の行にいつも時刻を書くので、行を直に書き換えて作る
    await runInDurableObject(f.stub, (_instance, s) => {
      s.storage.sql.exec("UPDATE fires SET lease_until = NULL");
    });
    expect(await fireRow(f)).toMatchObject({ status: "pending", lease_until: null });
    expect(await f.stub.beginFire(request)).toMatchObject({ go: true, port: "default" });
    expect(await fireRow(f)).toMatchObject({ lease_until: begunAt + FIRE_LEASE_MS });
  });

  it("待つ長さの上限を過ぎた依頼は、アラームより先に届いても、始めずに failed を返す", async () => {
    const { f, request, begunAt } = await begun(14002);
    // アラームは鳴らさず、時計だけを進める
    vi.setSystemTime(begunAt + MAX_FIRE_WAIT_MS);
    expect(await f.stub.beginFire(request)).toEqual({ go: false, reason: "failed" });
    expect(await fireRow(f)).toMatchObject({ status: "failed", lease_until: null });
    // 積んだままの依頼も届くが、呼ばずに受け取る
    await f.settle();
    expect(f.fire.calls).toHaveLength(0);
    expect(await f.planOf(14002)).toMatchObject({ phase: "human-wait", run: null });
  });
});

describe("口の名前の無い結果を受ける（fireResult）", () => {
  it("429 は delaySeconds だけ待たせ、上限の待ちとして残す。待たせた口は決めない", async () => {
    const { f, request } = await begun(14011);
    const result = failure(f, { kind: "rate-limited", delaySeconds: 600 });
    expect(await f.stub.fireResult(request, result)).toEqual({ gaveUp: false, delaySeconds: 600 });
    expect(await fireRow(f)).toEqual({
      status: "pending",
      lease_until: f.now + 600_000,
      failures: 0,
      rate_limited: 1,
      wait_port: null,
    });
    expect(await limitedPorts(f), "どの口の上限かは分からない").toEqual([]);
  });

  it("やり直せる失敗は、依頼ごとに数えて間を空ける（上限の待ちにはしない）", async () => {
    const { f, request } = await begun(14012);
    const result = failure(f, { kind: "error", retryable: true });
    for (const failures of [1, 2]) {
      const delaySeconds = backoffSeconds(failures);
      expect(await f.stub.fireResult(request, result)).toEqual({ gaveUp: false, delaySeconds });
      expect(await fireRow(f)).toEqual({
        status: "pending",
        lease_until: f.now + delaySeconds * 1000,
        failures,
        rate_limited: 0,
        wait_port: null,
      });
    }
  });

  it("やり直せない失敗は、1 回であきらめる", async () => {
    const { f, request } = await begun(14013);
    const result = failure(f, { kind: "error", retryable: false });
    expect(await f.stub.fireResult(request, result)).toEqual({ gaveUp: true, delaySeconds: null });
    expect(await fireRow(f)).toMatchObject({ status: "failed", failures: 1 });
  });
});

describe("待つ長さの上限を過ぎた後の結果を受ける（fireResult）", () => {
  it.each([
    ["口の名前がある", { port: "default" }],
    ["口の名前が無い", {}],
  ])("やり直せる失敗でも、あきらめる（%s）", async (_name, port) => {
    const { f, request, begunAt } = await begun(14021);
    vi.setSystemTime(begunAt + MAX_FIRE_WAIT_MS);
    const result = { ...failure(f, { kind: "error", retryable: true }), ...port };
    expect(await f.stub.fireResult(request, result)).toEqual({ gaveUp: true, delaySeconds: null });
    expect(await fireRow(f)).toMatchObject({ status: "failed", failures: 1 });
  });
});
