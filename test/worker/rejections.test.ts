import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import rebuildForTraces from "../../migrations/0009_rejections_traces.sql?raw";
import rejections from "../../queries/rejections.sql?raw";
import worker from "../../src/index.ts";
import { REJECTION_BUCKET_MS } from "../../src/ingest/core/rejection.ts";
import { MAX_RECORDS } from "../../src/telemetry/core/otlp.ts";
import { MAX_OTLP_BODY, type OtlpEnv } from "../../src/telemetry/otlp.ts";

const URL_BASE = "https://worker.example";
/** テストだけの鍵（本物ではない） */
const OTLP_KEY = "test-otlp-key";
const otlpEnv: OtlpEnv = { ...env, OTLP_KEY };
/** 残ってはいけない値の見本。ヘッダ・クエリ・本文・User-Agent・IP に入れて、表に出てこないことを見る */
const LEAK = "leak-value-ZQX81";
const T = Date.UTC(2026, 11, 15, 1, 0, 0);

type Row = {
  minute: number;
  port: string;
  method: string;
  status: number;
  reason: string;
  key_kind: string;
  count: number;
  first_at: number;
  last_at: number;
};

const rows = async () =>
  (
    await env.DB.prepare(
      // リポジトリの列は、下の作り替えの確かめ（0009 を流し直すと列が無くなる）で比べないので、選ばない
      `SELECT minute, port, method, status, reason, key_kind, count, first_at, last_at
       FROM rejected_requests ORDER BY minute, port, method, status, reason, key_kind`,
    ).all<Row>()
  ).results;

/** Worker の入り口（src/index.ts の fetch）を呼び、waitUntil（記録の書き込み）が終わるまで待つ */
async function call(request: Request, e: Env = env): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    request as Request<unknown, IncomingRequestCfProperties>,
    e,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

const post = (path: string, body: string, headers: Record<string, string> = {}) =>
  new Request(`${URL_BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM rejected_requests").run();
  vi.spyOn(Date, "now").mockReturnValue(T);
});
afterEach(() => {
  vi.restoreAllMocks();
});

type Case = {
  name: string;
  request: () => Request | Promise<Request>;
  env?: Env;
  expect: { port: string; method: string; status: number; reason: string; key_kind: string };
};

const signalBody = JSON.stringify({ kind: "alive", session_id: "s", hook: "PostToolUse" });
const claimBody = JSON.stringify({ issue: 7, run: 1 });
const doneBody = JSON.stringify({ issue: 7, run: 1, outcome: "pr-created" });
const tooManyLogs = JSON.stringify({
  resourceLogs: [
    { scopeLogs: [{ logRecords: Array.from({ length: MAX_RECORDS + 1 }, () => ({})) }] },
  ],
});

const CASES: Case[] = [
  {
    name: "/trial 知らない ID（鍵の無い口なので、当てる試みを数える）",
    request: () => post("/trial", JSON.stringify({ id: crypto.randomUUID() })),
    expect: { port: "other", method: "POST", status: 404, reason: "not-found", key_kind: "none" },
  },
  {
    name: "/policy 知らない ID",
    request: () => post("/policy", JSON.stringify({ id: crypto.randomUUID() })),
    env: { ...env, DIRECTOR_MODE: "live" } as unknown as Env,
    expect: { port: "other", method: "POST", status: 404, reason: "not-found", key_kind: "none" },
  },
  {
    name: "/split 知らない ID",
    request: () => post("/split", JSON.stringify({ id: crypto.randomUUID() })),
    expect: { port: "other", method: "POST", status: 404, reason: "not-found", key_kind: "none" },
  },
  // POST /github
  {
    name: "/github 署名が無い",
    request: () => post("/github", "{}", { "x-github-event": "ping", "x-github-delivery": "d" }),
    expect: {
      port: "github",
      method: "POST",
      status: 401,
      reason: "no-signature",
      key_kind: "none",
    },
  },
  {
    name: "/github 署名が合わない",
    request: () => post("/github", "{}", { "x-hub-signature-256": `sha256=${"0".repeat(64)}` }),
    expect: {
      port: "github",
      method: "POST",
      status: 401,
      reason: "bad-signature",
      key_kind: "signature",
    },
  },
  {
    name: "/github 秘密の値が置かれていない",
    request: () => post("/github", "{}", { "x-hub-signature-256": `sha256=${"0".repeat(64)}` }),
    env: { ...env, GITHUB_WEBHOOK_SECRET: "" },
    expect: {
      port: "github",
      method: "POST",
      status: 401,
      reason: "not-configured",
      key_kind: "signature",
    },
  },
  {
    name: "/github 配送の ID が無い",
    request: async () =>
      post("/github", "{}", {
        "x-hub-signature-256": await sign(env.GITHUB_WEBHOOK_SECRET, "{}"),
        "x-github-event": "ping",
      }),
    expect: {
      port: "github",
      method: "POST",
      status: 400,
      reason: "missing-header",
      key_kind: "signature",
    },
  },
  {
    name: "/github 本文が JSON ではない",
    request: async () =>
      post("/github", "not json", {
        "x-hub-signature-256": await sign(env.GITHUB_WEBHOOK_SECRET, "not json"),
        "x-github-event": "ping",
        "x-github-delivery": "d",
      }),
    expect: {
      port: "github",
      method: "POST",
      status: 400,
      reason: "bad-body",
      key_kind: "signature",
    },
  },
  // POST /signal
  {
    name: "/signal 鍵が無い",
    request: () => post("/signal", signalBody),
    expect: { port: "signal", method: "POST", status: 401, reason: "no-key", key_kind: "none" },
  },
  {
    name: "/signal 専用のヘッダの鍵が違う",
    request: () => post("/signal", signalBody, { "x-factory-signal-key": "wrong" }),
    expect: { port: "signal", method: "POST", status: 401, reason: "bad-key", key_kind: "header" },
  },
  {
    name: "/signal Bearer 以外の Authorization",
    request: () => post("/signal", signalBody, { authorization: "Basic abc" }),
    expect: {
      port: "signal",
      method: "POST",
      status: 401,
      reason: "no-key",
      key_kind: "authorization-other",
    },
  },
  {
    name: "/signal 本文が JSON ではない",
    request: () => post("/signal", "not json", bearer(env.SIGNAL_KEY)),
    expect: { port: "signal", method: "POST", status: 400, reason: "bad-body", key_kind: "bearer" },
  },
  {
    name: "/signal 知らせの形が合わない",
    request: () => post("/signal", "{}", { "x-factory-signal-key": env.SIGNAL_KEY }),
    expect: {
      port: "signal",
      method: "POST",
      status: 400,
      reason: "bad-shape",
      key_kind: "header",
    },
  },
  // POST /claim
  {
    name: "/claim Authorization に別の鍵（プロキシが差し込んだ OTLP の鍵など）",
    request: () => post("/claim", claimBody, bearer(OTLP_KEY)),
    expect: { port: "claim", method: "POST", status: 401, reason: "bad-key", key_kind: "bearer" },
  },
  {
    name: "/claim 専用のヘッダの鍵が違う",
    request: () => post("/claim", claimBody, { "x-factory-claim-key": "wrong" }),
    expect: { port: "claim", method: "POST", status: 401, reason: "bad-key", key_kind: "header" },
  },
  {
    name: "/claim 本文の形が合わない",
    request: () => post("/claim", "{}", { "x-factory-claim-key": env.ROUTINE_CLAIM_KEY }),
    expect: { port: "claim", method: "POST", status: 400, reason: "bad-shape", key_kind: "header" },
  },
  {
    name: "/claim 本文が JSON ではない",
    request: () => post("/claim", "not json", { "x-factory-claim-key": env.ROUTINE_CLAIM_KEY }),
    expect: { port: "claim", method: "POST", status: 400, reason: "bad-body", key_kind: "header" },
  },
  // POST /done
  {
    name: "/done 合言葉が無い",
    request: () => post("/done", doneBody),
    expect: { port: "done", method: "POST", status: 401, reason: "no-key", key_kind: "none" },
  },
  {
    name: "/done 合言葉が合わない",
    request: () => post("/done", doneBody, { "x-factory-done-token": "wrong" }),
    expect: { port: "done", method: "POST", status: 401, reason: "bad-key", key_kind: "header" },
  },
  {
    name: "/done 本文の形が合わない",
    request: () => post("/done", "{}", { "x-factory-done-token": "t" }),
    expect: { port: "done", method: "POST", status: 400, reason: "bad-shape", key_kind: "header" },
  },
  // GET /state
  {
    name: "/state 鍵が違う",
    request: () => new Request(`${URL_BASE}/state`, { headers: bearer("wrong") }),
    expect: { port: "state", method: "GET", status: 401, reason: "bad-key", key_kind: "bearer" },
  },
  // POST /otlp/v1/logs
  {
    name: "/otlp/v1/logs OTLP_KEY が置かれていない",
    request: () => post("/otlp/v1/logs", "{}", bearer(OTLP_KEY)),
    expect: {
      port: "otlp-logs",
      method: "POST",
      status: 401,
      reason: "not-configured",
      key_kind: "bearer",
    },
  },
  {
    name: "/otlp/v1/logs 鍵が無い",
    request: () => post("/otlp/v1/logs", "{}"),
    env: otlpEnv,
    expect: { port: "otlp-logs", method: "POST", status: 401, reason: "no-key", key_kind: "none" },
  },
  {
    name: "/otlp/v1/logs protobuf",
    request: () =>
      post("/otlp/v1/logs", "x", { ...bearer(OTLP_KEY), "content-type": "application/x-protobuf" }),
    env: otlpEnv,
    expect: {
      port: "otlp-logs",
      method: "POST",
      status: 415,
      reason: "bad-type",
      key_kind: "bearer",
    },
  },
  {
    name: "/otlp/v1/logs 圧縮",
    request: () => post("/otlp/v1/logs", "x", { ...bearer(OTLP_KEY), "content-encoding": "gzip" }),
    env: otlpEnv,
    expect: {
      port: "otlp-logs",
      method: "POST",
      status: 415,
      reason: "bad-encoding",
      key_kind: "bearer",
    },
  },
  {
    name: "/otlp/v1/logs 本文が大きすぎる",
    request: () => post("/otlp/v1/logs", "x".repeat(MAX_OTLP_BODY + 1), bearer(OTLP_KEY)),
    env: otlpEnv,
    expect: {
      port: "otlp-logs",
      method: "POST",
      status: 413,
      reason: "too-large",
      key_kind: "bearer",
    },
  },
  {
    name: "/otlp/v1/logs 記録が多すぎる",
    request: () => post("/otlp/v1/logs", tooManyLogs, bearer(OTLP_KEY)),
    env: otlpEnv,
    expect: {
      port: "otlp-logs",
      method: "POST",
      status: 413,
      reason: "too-many",
      key_kind: "bearer",
    },
  },
  {
    name: "/otlp/v1/logs 本文が JSON ではない",
    request: () => post("/otlp/v1/logs", "not json", bearer(OTLP_KEY)),
    env: otlpEnv,
    expect: {
      port: "otlp-logs",
      method: "POST",
      status: 400,
      reason: "bad-body",
      key_kind: "bearer",
    },
  },
  {
    name: "/otlp/v1/logs 形が合わない",
    request: () => post("/otlp/v1/logs", "[]", bearer(OTLP_KEY)),
    env: otlpEnv,
    expect: {
      port: "otlp-logs",
      method: "POST",
      status: 400,
      reason: "bad-shape",
      key_kind: "bearer",
    },
  },
  // POST /otlp/v1/metrics
  {
    name: "/otlp/v1/metrics 鍵が違う",
    request: () => post("/otlp/v1/metrics", "{}", bearer("wrong")),
    env: otlpEnv,
    expect: {
      port: "otlp-metrics",
      method: "POST",
      status: 401,
      reason: "bad-key",
      key_kind: "bearer",
    },
  },
  {
    name: "/otlp/v1/metrics 形が合わない",
    request: () => post("/otlp/v1/metrics", "[]", bearer(OTLP_KEY)),
    env: otlpEnv,
    expect: {
      port: "otlp-metrics",
      method: "POST",
      status: 400,
      reason: "bad-shape",
      key_kind: "bearer",
    },
  },
  // POST /otlp/v1/traces
  {
    name: "/otlp/v1/traces 鍵が無い",
    request: () => post("/otlp/v1/traces", "{}"),
    env: otlpEnv,
    expect: {
      port: "otlp-traces",
      method: "POST",
      status: 401,
      reason: "no-key",
      key_kind: "none",
    },
  },
  {
    name: "/otlp/v1/traces 鍵が違う",
    request: () => post("/otlp/v1/traces", "{}", bearer("wrong")),
    env: otlpEnv,
    expect: {
      port: "otlp-traces",
      method: "POST",
      status: 401,
      reason: "bad-key",
      key_kind: "bearer",
    },
  },
  {
    name: "/otlp/v1/traces protobuf",
    request: () =>
      post("/otlp/v1/traces", "x", {
        ...bearer(OTLP_KEY),
        "content-type": "application/x-protobuf",
      }),
    env: otlpEnv,
    expect: {
      port: "otlp-traces",
      method: "POST",
      status: 415,
      reason: "bad-type",
      key_kind: "bearer",
    },
  },
  {
    name: "/otlp/v1/traces 形が合わない",
    request: () => post("/otlp/v1/traces", '{"resourceSpans":{}}', bearer(OTLP_KEY)),
    env: otlpEnv,
    expect: {
      port: "otlp-traces",
      method: "POST",
      status: 400,
      reason: "bad-shape",
      key_kind: "bearer",
    },
  },
  // 口・メソッドの外れ
  {
    name: "知らないパス",
    request: () => post("/wp-login.php", "{}"),
    expect: { port: "other", method: "POST", status: 404, reason: "not-found", key_kind: "none" },
  },
  {
    name: "口に合わないメソッド",
    request: () => new Request(`${URL_BASE}/claim`, { headers: bearer("wrong") }),
    expect: { port: "claim", method: "GET", status: 405, reason: "bad-method", key_kind: "bearer" },
  },
  {
    name: "知らないメソッド",
    request: () => new Request(`${URL_BASE}/signal`, { method: "PROPFIND" }),
    expect: {
      port: "signal",
      method: "OTHER",
      status: 405,
      reason: "bad-method",
      key_kind: "none",
    },
  },
];

describe("断ったリクエストの記録（rejected_requests）", () => {
  it.each(CASES)("$name: 1 行残る", async (c) => {
    const response = await call(await c.request(), c.env);
    expect(response.status).toBe(c.expect.status);
    expect(await rows()).toEqual([{ ...c.expect, minute: T, count: 1, first_at: T, last_at: T }]);
  });

  it("受けたリクエストは残さない", async () => {
    expect((await call(new Request(`${URL_BASE}/health`))).status).toBe(200);
    const state = new Request(`${URL_BASE}/state`, { headers: bearer(env.STATE_READ_KEY) });
    expect((await call(state)).status).toBe(200);
    expect(await rows()).toEqual([]);
  });

  it("ヘッダの値・鍵・本文・クエリ・IP・User-Agent は残さない", async () => {
    const request = new Request(`${URL_BASE}/claim?token=${encodeURIComponent(LEAK)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${LEAK}`,
        "user-agent": LEAK,
        "cf-connecting-ip": "203.0.113.7",
        "x-forwarded-for": "203.0.113.7",
      },
      body: JSON.stringify({ issue: 7, run: 1, session_id: LEAK }),
    });
    expect((await call(request)).status).toBe(401);
    const unknown = new Request(
      `${URL_BASE}/${encodeURIComponent(LEAK)}?q=${encodeURIComponent(LEAK)}`,
      {
        headers: { "x-factory-claim-key": LEAK, "user-agent": LEAK },
      },
    );
    expect((await call(unknown)).status).toBe(404);

    const all = await rows();
    expect(all.map((r) => [r.port, r.reason, r.key_kind])).toEqual([
      ["claim", "bad-key", "bearer"],
      ["other", "not-found", "none"],
    ]);
    const dump = JSON.stringify(all);
    for (const value of [LEAK, "203.0.113.7", "token", "Bearer", "/claim"]) {
      expect(dump).not.toContain(value);
    }
    // 表の列は決まったものだけ（値を入れる列を後から足していない）
    const columns = (
      await env.DB.prepare("SELECT name FROM pragma_table_info('rejected_requests')").all<{
        name: string;
      }>()
    ).results.map((c) => c.name);
    expect(columns).toEqual([
      "repository",
      "minute",
      "port",
      "method",
      "status",
      "reason",
      "key_kind",
      "count",
      "first_at",
      "last_at",
    ]);
  });

  it("同じ分・口・メソッド・状態・理由・鍵の種類は 1 行にまとめて数える。分か理由が違えば別の行", async () => {
    const wrong = () => post("/claim", claimBody, bearer("wrong"));
    const now = vi.mocked(Date.now);
    for (const at of [T, T + 1_000, T + REJECTION_BUCKET_MS - 1]) {
      now.mockReturnValue(at);
      await call(wrong());
    }
    now.mockReturnValue(T + 5_000);
    await call(post("/claim", claimBody));
    now.mockReturnValue(T + REJECTION_BUCKET_MS);
    await call(wrong());

    expect(await rows()).toEqual([
      {
        minute: T,
        port: "claim",
        method: "POST",
        status: 401,
        reason: "bad-key",
        key_kind: "bearer",
        count: 3,
        first_at: T,
        last_at: T + REJECTION_BUCKET_MS - 1,
      },
      {
        minute: T,
        port: "claim",
        method: "POST",
        status: 401,
        reason: "no-key",
        key_kind: "none",
        count: 1,
        first_at: T + 5_000,
        last_at: T + 5_000,
      },
      {
        minute: T + REJECTION_BUCKET_MS,
        port: "claim",
        method: "POST",
        status: 401,
        reason: "bad-key",
        key_kind: "bearer",
        count: 1,
        first_at: T + REJECTION_BUCKET_MS,
        last_at: T + REJECTION_BUCKET_MS,
      },
    ]);
  });

  it("大量に断っても、行は増えない（1 分に同じ断り方は 1 行）", async () => {
    for (let i = 0; i < 200; i++) await call(post("/signal", signalBody, bearer("wrong")));
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0].count).toBe(200);
  });

  it("書き込みに失敗しても、応答は変わらない", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const expected = await call(post("/claim", claimBody, bearer("wrong")));

    const throwing = {
      ...env,
      DB: {
        prepare() {
          throw new Error("D1 が落ちている");
        },
      },
    } as unknown as Env;
    const rejecting = {
      ...env,
      DB: {
        prepare: () => ({
          bind: () => ({ run: () => Promise.reject(new Error("D1 が落ちている")) }),
        }),
      },
    } as unknown as Env;
    for (const broken of [throwing, rejecting]) {
      const response = await call(post("/claim", claimBody, bearer("wrong")), broken);
      expect(response.status).toBe(expected.status);
      expect(await response.json()).toEqual(await expected.clone().json());
      const notFound = await call(new Request(`${URL_BASE}/nope`), broken);
      expect(notFound.status).toBe(404);
    }
    expect(error).toHaveBeenCalledWith("断ったリクエストを記録できませんでした", expect.any(Error));
    // 書けた 1 回だけが残る
    expect((await rows()).map((r) => r.count)).toEqual([1]);
  });
});

describe("queries/rejections.sql", () => {
  it("口・状態・理由・鍵の種類ごとに、回数と分の数を出す", async () => {
    const now = vi.mocked(Date.now);
    for (const at of [T, T + 1_000, T + 2 * REJECTION_BUCKET_MS]) {
      now.mockReturnValue(at);
      await call(post("/claim", claimBody, bearer(OTLP_KEY)));
    }
    now.mockReturnValue(T + 3_000);
    await call(
      post("/otlp/v1/logs", "x", { ...bearer(OTLP_KEY), "content-type": "application/x-protobuf" }),
      otlpEnv,
    );

    const result = (await env.DB.prepare(rejections).all()).results;
    expect(result).toEqual([
      {
        repository: env.GITHUB_REPOSITORY,
        port: "claim",
        status: 401,
        reason: "bad-key",
        key_kind: "bearer",
        n: 3,
        minutes: 2,
        first_at: T,
        last_at: T + 2 * REJECTION_BUCKET_MS,
      },
      {
        repository: env.GITHUB_REPOSITORY,
        port: "otlp-logs",
        status: 415,
        reason: "bad-type",
        key_kind: "bearer",
        n: 1,
        minutes: 1,
        first_at: T + 3_000,
        last_at: T + 3_000,
      },
    ]);
  });
});

describe("migrations/0009_rejections_traces.sql（口に otlp-traces を足す作り替え）", () => {
  /** マイグレーションの文を 1 つずつに分ける（行の頭の -- の注釈を外し、; で区切る） */
  const statements = (sql: string) =>
    sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

  it("今ある行を保ったまま作り替え、otlp-traces を受け、知らない口は CHECK で断る", async () => {
    const insert = (minute: number, port: string, count: number) =>
      env.DB.prepare(
        `INSERT INTO rejected_requests
           (minute, port, method, status, reason, key_kind, count, first_at, last_at)
         VALUES (?, ?, 'POST', 401, 'bad-key', 'bearer', ?, ?, ?)`,
      ).bind(minute, port, count, minute, minute + 1);
    await env.DB.batch([insert(T, "claim", 3), insert(T + REJECTION_BUCKET_MS, "otlp-logs", 5)]);
    const before = await rows();

    // テストの前にもう当ててあるので、同じ作り替えをもう一度流しても行が変わらないことを見る
    await env.DB.batch(statements(rebuildForTraces).map((s) => env.DB.prepare(s)));
    expect(await rows()).toEqual(before);
    const index = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'rejected_requests_port'",
    ).first<{ name: string }>();
    expect(index?.name).toBe("rejected_requests_port");

    await insert(T, "otlp-traces", 1).run();
    expect((await rows()).map((r) => r.port)).toEqual(["claim", "otlp-traces", "otlp-logs"]);
    await expect(insert(T, "otlp-unknown", 1).run()).rejects.toThrow(/CHECK/u);
  });
});
