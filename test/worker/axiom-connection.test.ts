/**
 * 管理画面での Axiom の登録とテスト送信（src/console/axiom-api.ts）。本体の Worker の入り口まで通す。Axiom は偽物で、
 * トークン・データセットはすべて作り物
 */
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  connectAxiom,
  disconnectAxiom,
  showAxiom,
  testAxiom,
} from "../../src/console/axiom-api.ts";
import {
  forgetStoredConnections,
  withStoredConnections,
} from "../../src/dispatch/stored-connections.ts";
import app from "../../src/index.ts";
import { newKey } from "./support/stored-port.ts";

const TOKEN = "xaat-00000000-test-not-a-real-token";
const DOMAIN = "eu-central-1.aws.edge.axiom.co";
const SETS = { logs: "factory-logs", traces: "factory-traces", metrics: "factory-metrics" };
const INPUT = { token: TOKEN, domain: DOMAIN, ...SETS };
const STORED = {
  AXIOM_TOKEN: TOKEN,
  AXIOM_DOMAIN: DOMAIN,
  AXIOM_DATASET_LOGS: SETS.logs,
  AXIOM_DATASET_TRACES: SETS.traces,
  AXIOM_DATASET_METRICS: SETS.metrics,
};
const PLACED = {
  AXIOM_TOKEN: "from-env",
  AXIOM_DOMAIN: "axiom.invalid",
  AXIOM_DATASET_LOGS: "env-logs",
  AXIOM_DATASET_TRACES: "env-traces",
  AXIOM_DATASET_METRICS: "env-metrics",
};

const consoleEnv = { DB: env.DB, CONSOLE_ADMINS: "boss" };
const person = (login: string) => ({
  login,
  accounts: ["acme"],
  view: "view",
  sub: "access-user",
  exp: Date.now() + 600_000,
});
const BOSS = person("Boss");

let key: Awaited<ReturnType<typeof newKey>>;
/** 種類ごとの Axiom の答え。null は届かない */
let statuses: Record<string, number | null> = {};
/** 種類ごとの Axiom の答えの本文 */
let answers: Record<string, unknown> = {};
let written: { url: string; dataset: string | null; token: string | null; body: unknown }[] = [];

beforeAll(async () => {
  key = await newKey();
});

const axiom: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const { pathname } = new URL(request.url);
  const kind = pathname.split("/").at(-1) ?? "";
  written.push({
    url: request.url,
    dataset: request.headers.get(`x-axiom-${kind === "metrics" ? "metrics-" : ""}dataset`),
    token: request.headers.get("authorization"),
    body: await request.json(),
  });
  const status = statuses[kind] ?? null;
  if (status === null) throw new TypeError("届かない（試験）");
  return Response.json(answers[kind] ?? {}, { status });
};

beforeEach(async () => {
  statuses = { logs: 200, traces: 200, metrics: 200 };
  answers = {};
  written = [];
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO fire_port_keys (account, key_id, public_jwk, updated_at) VALUES ('acme', ?, ?, 0)",
    ).bind(key.keyId, key.publicJwk),
    env.DB.prepare(
      "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, 0)",
    ).bind(JSON.stringify({ url: "https://worker.example", axiom_env: true })),
  ]);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(globalThis, "fetch").mockImplementation(axiom);
});

afterEach(async () => {
  vi.restoreAllMocks();
  forgetStoredConnections();
  for (const table of ["connections", "connection_tests", "fire_port_keys", "worker_status"]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
});

const workerEnv = (over: object = {}) =>
  ({
    ...env,
    FIRE_PORTS_PRIVATE_KEY: key.privateJwk,
    GITHUB_REPOSITORY: "",
    ...PLACED,
    ...over,
  }) as unknown as Env;

const connect = (over: object = {}, who = BOSS) =>
  connectAxiom(consoleEnv, who, "acme", { body: { ...INPUT, ...over }, now: 1, fetch: axiom });

const tryIt = (over: object = {}, who = BOSS) =>
  testAxiom(consoleEnv, who, "acme", {
    body: {},
    now: Date.now(),
    fetch: (input, init) => {
      const request = new Request<unknown, IncomingRequestCfProperties>(
        input as string,
        init as object,
      );
      return Promise.resolve(app.fetch(request, workerEnv(over), createExecutionContext()));
    },
  });

const stored = () => env.DB.prepare("SELECT * FROM connections").first();

describe("Axiom の登録", () => {
  it("3 つのデータセットに 1 件ずつ書けたら置き、本体の Worker がその値で動く。トークンは出さない", async () => {
    const before = await showAxiom(consoleEnv, person("dev-a"), "acme");
    expect(before.body).toMatchObject({ admin: false, source: "env", stored: null });
    const saved = await connect({ token: ` ${TOKEN}\n` });
    expect(saved.status).toBe(200);
    expect(written.map(({ url, dataset, token }) => ({ url, dataset, token }))).toEqual(
      Object.entries(SETS).map(([kind, dataset]) => ({
        url: `https://${DOMAIN}/v1/${kind}`,
        dataset,
        token: `Bearer ${TOKEN}`,
      })),
    );
    const shown = await showAxiom(consoleEnv, BOSS, "acme");
    expect(shown.body).toMatchObject({
      source: "stored",
      stored: { current: true, shown: { domain: DOMAIN, ...SETS, metrics_ok: true } },
    });
    expect(JSON.stringify([saved, shown, await stored()])).not.toContain(TOKEN);
    expect(await withStoredConnections(workerEnv())).toMatchObject(STORED);
    await disconnectAxiom(consoleEnv, BOSS, "acme");
    forgetStoredConnections();
    expect(await withStoredConnections(workerEnv())).toMatchObject(PLACED);
  });

  it("メトリクスだけが JSON を断られるときは、そのことを添えて置く", async () => {
    statuses["metrics"] = 415;
    expect((await connect()).status).toBe(200);
    const shown = await showAxiom(consoleEnv, BOSS, "acme");
    expect(shown.body).toMatchObject({ stored: { shown: { metrics_ok: false } } });
  });

  it.each([
    ["トークンが違う", { logs: 401, traces: 401, metrics: 401 }, 400, "ログ 401・トレース 401"],
    ["データセットが無い", { logs: 200, traces: 404, metrics: 200 }, 400, "トレース 404"],
    ["ログが JSON を断る", { logs: 415, traces: 200, metrics: 200 }, 400, "ログ 415"],
    ["混んでいる", { logs: 200, traces: 429, metrics: 200 }, 502, "時間をおいて"],
    ["届かない", { logs: null, traces: null, metrics: null }, 502, "時間をおいて"],
  ])("書けなければ、置かずに断る（%s）", async (_, codes, status, words) => {
    statuses = codes;
    const got = await connect();
    expect(got.status).toBe(status);
    expect(JSON.stringify(got.body)).toContain(words);
    expect(await stored()).toBeNull();
  });

  it("200 でも記録を断る答えなら、置かずに断る。件数が 0 なら断られていない", async () => {
    answers = { logs: { partialSuccess: { rejectedLogRecords: "0" } } };
    expect((await connect()).status).toBe(200);
    answers = { traces: { partialSuccess: { rejectedSpans: "1", errorMessage: "だめ" } } };
    const got = await tryIt();
    expect(got.status).toBe(400);
    expect(JSON.stringify(got.body)).toContain("トレース 記録を断られました");
  });

  it("管理しない人・Axiom でない送り先・個人のトークン・鍵の無いアカウントは、何も書かずに断る", async () => {
    const refused = [
      await connect({}, person("dev-a")),
      await connect({ domain: "evil.example" }),
      await connect({ token: "xapt-00000000-personal" }),
      await connect({ logs: "a b" }),
    ];
    await env.DB.exec("DELETE FROM fire_port_keys");
    refused.push(await connect());
    expect(refused.map(({ status }) => status)).toEqual([403, 400, 400, 400, 409]);
    expect((await disconnectAxiom(consoleEnv, person("dev-a"), "acme")).status).toBe(403);
    expect((await tryIt({}, person("dev-a"))).status).toBe(403);
    expect(written).toEqual([]);
  });
});

describe("Axiom のテスト送信", () => {
  it("本体の Worker が、登録した設定で 1 件ずつ書く", async () => {
    await connect();
    written = [];
    expect(await tryIt()).toEqual({ status: 200, body: { metrics_ok: true } });
    expect(written.map(({ dataset }) => dataset)).toEqual(Object.values(SETS));
  });

  it("登録した直後も、消した直後も、今の設定で試す", async () => {
    await tryIt();
    await connect();
    written = [];
    await tryIt();
    await disconnectAxiom(consoleEnv, BOSS, "acme");
    await tryIt();
    const hosts = written.map(({ url }) => new URL(url).host);
    expect([...new Set(hosts)]).toEqual([DOMAIN, "axiom.invalid"]);
  });

  it("登録を読み直せなければ、前の設定では試さない", async () => {
    await tryIt();
    written = [];
    const prepare = env.DB.prepare.bind(env.DB);
    const DB = {
      prepare: (sql: string) => {
        if (sql.includes("FROM connections")) throw new Error("読めない（試験）");
        return prepare(sql);
      },
    };
    expect((await tryIt({ DB })).status).toBe(502);
    expect(written).toEqual([]);
  });

  it("登録が無ければ環境の値で試し、書けなければ理由を返す", async () => {
    statuses["traces"] = 403;
    const got = await tryIt();
    expect(got.status).toBe(400);
    expect(JSON.stringify(got.body)).toContain("トレース 403");
    expect(new Set(written.map(({ url }) => new URL(url).host))).toEqual(
      new Set(["axiom.invalid"]),
    );
  });

  it("設定がそろっていなければ、無いと言う。本体の Worker に届かなければ、結果が無いと言う", async () => {
    expect((await tryIt({ AXIOM_DATASET_METRICS: "" })).status).toBe(409);
    const lost = await testAxiom(consoleEnv, BOSS, "acme", {
      body: {},
      now: Date.now(),
      fetch: () => Promise.reject(new TypeError("届かない")),
    });
    expect(lost.status).toBe(502);
    expect(written).toEqual([]);
  });
});
