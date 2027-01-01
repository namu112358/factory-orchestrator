/**
 * 配り直しの直後、Worker は新しい版でオーケストレーター（Durable Object）が前の版のまま動き、オーケストレーターに無い関数を呼ぶと
 * 「The RPC receiver does not implement the method」で落ちる場面。
 * 受け口の渡し（handOver）は少し待ってやり直し、それでも渡せなければ受け箱に入れる。GET /state は項目を抜いて 200 を返す。
 */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { MISSING_METHOD_RETRIES, MISSING_METHOD_RETRY_WAIT_MS } from "../../src/d1/core/retry.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import { handOver } from "../../src/ingest/forward.ts";
import { handleState } from "../../src/telemetry/state.ts";
import { clearRecords } from "./support/records.ts";

const MISSING = 'The RPC receiver does not implement the method "receive".';

/** receive が、最初の failures 回だけ message で落ち、その後は渡せる偽のオーケストレーター */
function flakyDirector(failures: number, message: string) {
  let calls = 0;
  const workerEnv = {
    ...env,
    DIRECTOR: {
      getByName: () => ({
        receive: () =>
          promiseOf(() => {
            calls++;
            if (calls <= failures) throw new Error(message);
            return { duplicate: false };
          }),
      }),
    } as unknown as Env["DIRECTOR"],
  };
  return { workerEnv, calls: () => calls };
}

/** 受けた中身をそのまま控え、duplicate を返す偽のオーケストレーター */
function recordingDirector(duplicate: boolean) {
  const received: unknown[] = [];
  const workerEnv = {
    ...env,
    DIRECTOR: {
      getByName: () => ({
        receive: (delivery: unknown) => {
          received.push(delivery);
          return Promise.resolve({ duplicate });
        },
      }),
    } as unknown as Env["DIRECTOR"],
  };
  return { workerEnv, received };
}

/** 待った時間を数え、実時間は待たない */
function recordingSleep() {
  const waits: number[] = [];
  return {
    waits,
    sleep: (ms: number) => {
      waits.push(ms);
      return Promise.resolve();
    },
  };
}

let seq = 0;
const newDelivery = () => `skew-${Date.now()}-${++seq}`;
const input = { issue: 2721, event: { type: "ready" as const, at: 1 } };

const inboxRows = (delivery: string) =>
  env.DB.prepare("SELECT COUNT(*) AS n FROM director_inbox WHERE delivery_id = ?")
    .bind(delivery)
    .first<{ n: number }>()
    .then((row) => row?.n ?? 0);

describe("受け口の渡しが「関数が無い」に耐える（Issue #272）", () => {
  beforeEach(async () => {
    await clearRecords();
  });

  it("最初の何回か「関数が無い」で落ち、次に渡せるオーケストレーターなら delivered。受け箱に行は残らない", async () => {
    const director = flakyDirector(2, MISSING);
    const { waits, sleep } = recordingSleep();
    const delivery = newDelivery();

    expect(await handOver(director.workerEnv, delivery, input, 1, { sleep })).toBe("delivered");
    expect(director.calls(), "2 回落ちて 3 回めで渡せた").toBe(3);
    expect(waits).toEqual([MISSING_METHOD_RETRY_WAIT_MS, MISSING_METHOD_RETRY_WAIT_MS]);
    expect(await inboxRows(delivery), "受け箱に入れない").toBe(0);
  });

  it("ずっと「関数が無い」で落ちるオーケストレーターなら、決まった回数だけやり直した後、受け箱に入れる", async () => {
    const director = flakyDirector(Number.POSITIVE_INFINITY, MISSING);
    const { waits, sleep } = recordingSleep();
    const delivery = newDelivery();

    expect(await handOver(director.workerEnv, delivery, input, 1, { sleep })).toBe("inbox");
    expect(director.calls(), "最初の 1 回とやり直しの回数").toBe(1 + MISSING_METHOD_RETRIES);
    expect(waits).toHaveLength(MISSING_METHOD_RETRIES);
    expect(await inboxRows(delivery), "受け箱に入れた").toBe(1);
  });

  it("ほかの誤りでは、やり直さずに受け箱に入れる", async () => {
    const director = flakyDirector(1, "オーケストレーターに届かない（テストで起こす）");
    const { waits, sleep } = recordingSleep();
    const delivery = newDelivery();

    expect(await handOver(director.workerEnv, delivery, input, 1, { sleep })).toBe("inbox");
    expect(director.calls(), "やり直さない").toBe(1);
    expect(waits).toEqual([]);
    expect(await inboxRows(delivery)).toBe(1);
  });

  it("オーケストレーターが前に受けていた配送なら duplicate。受け箱に行は残らない", async () => {
    const director = recordingDirector(true);
    const delivery = newDelivery();

    expect(await handOver(director.workerEnv, delivery, input, 1)).toBe("duplicate");
    expect(director.received).toHaveLength(1);
    expect(await inboxRows(delivery), "受け箱に入れない").toBe(0);
  });

  it("オーケストレーターにも受け箱にも届かなければ、例外を投げずに failed", async () => {
    const director = flakyDirector(1, "オーケストレーターに届かない（テストで起こす）");
    const workerEnv = {
      ...director.workerEnv,
      DB: {
        prepare: () => {
          throw new Error("D1 に書けない（テストで起こす）");
        },
      } as unknown as D1Database,
    };
    const delivery = newDelivery();

    expect(await handOver(workerEnv, delivery, input, 1)).toBe("failed");
    expect(await inboxRows(delivery)).toBe(0);
  });

  it("people・pull・baseMoved は、あるときだけキーを付けて渡す", async () => {
    const director = recordingDirector(false);
    const people = { sender: "alice", assignee: null, author: "bob", mark: false };
    const pull = {
      kind: "check" as const,
      id: 1,
      pr: 2,
      issue: 2721,
      sha: "abc123",
      name: "check",
      appSlug: "github-actions",
      conclusion: "success",
      startedAt: 1,
      completedAt: 2,
    };
    const bare = newDelivery();
    const full = newDelivery();

    await handOver(director.workerEnv, bare, input, 1);
    await handOver(
      director.workerEnv,
      full,
      { issue: 0, event: null, people, pull, baseMoved: true },
      3,
    );

    // toEqual は undefined のキーを見逃すので、toStrictEqual で比べる
    expect(director.received).toStrictEqual([
      { deliveryId: bare, issue: input.issue, event: input.event, receivedAt: 1 },
      { deliveryId: full, issue: 0, event: null, people, pull, baseMoved: true, receivedAt: 3 },
    ]);
  });
});

/** 全部の項目が読めたときの、GET /state の答えの項目の並び */
const STATE_KEYS = [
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
];

describe("GET /state が「関数が無い」に耐える（Issue #272）", () => {
  const request = () =>
    new Request("https://worker.example/state", {
      headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
    });
  const missing = () =>
    Promise.reject(new Error('The RPC receiver does not implement the method "firePorts".'));
  /** オーケストレーターの関数の一部を差し替えた env */
  const directorWith = (overrides: Record<string, () => Promise<unknown>>) => ({
    ...env,
    DIRECTOR: {
      getByName: () => ({
        planSnapshot: () => Promise.resolve([{ issue: 2722, run: 1 }]),
        fireLimits: () =>
          Promise.resolve({
            ports: [],
            waits: [{ issue: 2722, run: 1, wait: { until: 5, port: "default" } }],
          }),
        firePorts: () => Promise.resolve([]),
        fireAccounts: () => Promise.resolve([]),
        d1Status: () => Promise.resolve({ failing: false }),
        sqlUsage: () => Promise.resolve({ day: "1970-01-01" }),
        catchUpStatus: () => Promise.resolve({ pending: null, last: null }),
        axiomCounts: () =>
          Promise.resolve({
            enqueued: 0,
            sent: 0,
            gaveUp: 0,
            tooLarge: 0,
            enqueueFailed: 0,
          }),
        claimAuth: () =>
          Promise.resolve({ key: { count: 0, lastAt: null }, token: { count: 0, lastAt: null } }),
        afkPeople: () => Promise.resolve([]),
        ...overrides,
      }),
    } as unknown as Env["DIRECTOR"],
  });

  it("全部ある通常の形では、unavailable が空の配列", async () => {
    const response = await handleState(request(), directorWith({}));
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect(Object.keys(body)).toEqual(STATE_KEYS);
    expect(body.unavailable).toEqual([]);
    expect(body.plan).toEqual([{ issue: 2722, run: 1, fireWait: { until: 5, port: "default" } }]);
    // 前の版のオーケストレーターの fireLimits は accountRests を返さない。そのときは空の配列
    expect(body.accountRests).toEqual([]);
  });

  it("firePorts が「関数が無い」で落ちたら、200 を返し、firePorts を抜いて unavailable に入れる", async () => {
    const response = await handleState(request(), directorWith({ firePorts: missing }));
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect("firePorts" in body).toBe(false);
    expect(body.unavailable).toEqual(["firePorts"]);
    expect(Object.keys(body)).toEqual(STATE_KEYS.filter((key) => key !== "firePorts"));
  });

  it("sqlUsage（後から足した関数。Issue #285）が「関数が無い」で落ちたら、sqlUsage を抜いて unavailable に入れる", async () => {
    const response = await handleState(request(), directorWith({ sqlUsage: missing }));
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect("sqlUsage" in body).toBe(false);
    expect(body.unavailable).toEqual(["sqlUsage"]);
    expect(Object.keys(body)).toEqual(STATE_KEYS.filter((key) => key !== "sqlUsage"));
  });

  it("axiomCounts（後から足した関数。Issue #320）が「関数が無い」で落ちたら、axiom を抜いて unavailable に入れる", async () => {
    const response = await handleState(request(), directorWith({ axiomCounts: missing }));
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect("axiom" in body).toBe(false);
    expect(body.unavailable).toEqual(["axiom"]);
  });

  it("fireAccounts（後から足した関数。Issue #306）が「関数が無い」で落ちたら、fireAccounts を抜いて unavailable に入れる（firePortOrder は出す）", async () => {
    const response = await handleState(request(), directorWith({ fireAccounts: missing }));
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect("fireAccounts" in body).toBe(false);
    expect(body.unavailable).toEqual(["fireAccounts"]);
    expect(body.firePortOrder).toBe("first");
  });

  it("claimAuth（後から足した関数）が「関数が無い」で落ちたら、claimAuth を抜いて unavailable に入れる", async () => {
    const response = await handleState(request(), directorWith({ claimAuth: missing }));
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect("claimAuth" in body).toBe(false);
    expect(body.unavailable).toEqual(["claimAuth"]);
  });

  it("catchUpStatus（後から足した関数。Issue #327）が「関数が無い」で落ちたら、catchUp を抜いて unavailable に入れる", async () => {
    const response = await handleState(request(), directorWith({ catchUpStatus: missing }));
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect("catchUp" in body).toBe(false);
    expect(body.unavailable).toEqual(["catchUp"]);
  });

  it("fireLimits が「関数が無い」で落ちたら、ports を抜き、plan の各行の fireWait は null", async () => {
    const response = await handleState(request(), directorWith({ fireLimits: missing }));
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect("ports" in body).toBe(false);
    expect("accountRests" in body).toBe(false);
    expect(body.unavailable).toEqual(["ports"]);
    expect(body.plan).toEqual([{ issue: 2722, run: 1, fireWait: null }]);
  });

  it.each([
    ["d1", "d1Status"],
    ["plan", "planSnapshot"],
    ["afk", "afkPeople"],
  ])(
    "%s（%s）が「関数が無い」で落ちたら、その項目だけを抜いて unavailable に入れ、残りの並びは変えない",
    async (key, method) => {
      const response = await handleState(request(), directorWith({ [method]: missing }));
      expect(response.status).toBe(200);
      const body = await response.json<Record<string, unknown>>();
      expect(body.unavailable).toEqual([key]);
      expect(Object.keys(body)).toEqual(STATE_KEYS.filter((k) => k !== key));
    },
  );

  it("「関数が無い」以外の誤りは、今と同じく落とす", async () => {
    const env2 = directorWith({
      d1Status: () => Promise.reject(new Error("オーケストレーターに届かない（テストで起こす）")),
    });
    await expect(handleState(request(), env2)).rejects.toThrow("オーケストレーターに届かない");
  });
});
