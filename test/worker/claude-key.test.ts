/**
 * 管理画面での Claude API のキーの登録（src/console/claude-key-api.ts）。鍵・キー・Access の印はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetAccessKeys } from "../../src/console/access.ts";
import { sealSession, SESSION_COOKIE } from "../../src/console/session.ts";
import { type ConsoleEnv, handleConsole } from "../../src/console/worker.ts";
import { claudeKeyOf } from "../../src/dispatch/stored-claude-key.ts";
import { newKey } from "./support/stored-port.ts";

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "aud-of-console";
const NOW = 1_800_000_000_000;
const SESSION_KEY = "k".repeat(48);
const PATH = "https://console.example/api/accounts/acme/claude";
const API_KEY = "sk-ant-test-not-a-real-key-QX77";
const B64 = { alphabet: "base64url", omitPadding: true } as const;
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

let jwk: JsonWebKey;
let accessToken = "";
let portKey: Awaited<ReturnType<typeof newKey>>;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  jwk = { ...exported, kid: "team-key" } as JsonWebKey;
  const part = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).toBase64(B64);
  const claims = { iss: TEAM, aud: [AUD], exp: NOW / 1000 + 600, sub: "access-user" };
  const signed = `${part({ alg: "RS256", kid: "team-key" })}.${part(claims)}`;
  const mac = await crypto.subtle.sign(RS256, pair.privateKey, new TextEncoder().encode(signed));
  accessToken = `${signed}.${new Uint8Array(mac).toBase64(B64)}`;
  portKey = await newKey();
});

/** Claude API に届いたキー */
const checked: string[] = [];

function claudeModels(request: Request): Response {
  const given = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
  checked.push(given);
  if (given === API_KEY) return Response.json({ data: [], has_more: false });
  const status = given.includes("down") ? 503 : 401;
  return Response.json({ type: "error", error: { type: "x", message: given } }, { status });
}

const outside = ((input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  if (request.url.startsWith("https://api.anthropic.com/v1/models")) {
    return Promise.resolve(claudeModels(request));
  }
  return Promise.resolve(Response.json({ keys: [jwk] }));
}) as typeof fetch;

type Call = { login?: string; accounts?: string[]; body?: unknown; own?: boolean };

async function call(method: string, c: Call = {}): Promise<Response> {
  const who = {
    login: c.login ?? "Boss",
    accounts: c.accounts ?? ["acme"],
    view: "view-of-test",
    sub: "access-user",
    exp: NOW + 600_000,
  };
  const headers = new Headers({
    "cf-access-jwt-assertion": accessToken,
    cookie: `${SESSION_COOKIE}=${await sealSession(SESSION_KEY, who)}`,
  });
  if (c.own !== false) headers.set("x-factory-console", "1");
  const consoleEnv: ConsoleEnv = {
    DB: env.DB,
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    CONSOLE_SESSION_KEY: SESSION_KEY,
    CONSOLE_ADMINS: "boss",
  };
  const body = method === "GET" ? {} : { body: JSON.stringify(c.body ?? {}) };
  const request = new Request(PATH, { method, headers, ...body });
  return handleConsole(request, consoleEnv, {
    fetch: outside,
    now: () => NOW,
    screen: () => Promise.resolve(new Response("screen")),
  });
}

const register = (key: string, c: Call = {}) => call("PUT", { ...c, body: { key } });

const opened = (account = "acme", privateJwk = portKey.privateJwk) =>
  claudeKeyOf({ DB: env.DB, FIRE_PORTS_PRIVATE_KEY: privateJwk }, account);

beforeEach(async () => {
  await env.DB.prepare(
    "INSERT INTO fire_port_keys (account, key_id, public_jwk, updated_at) VALUES ('acme', ?, ?, 0)",
  )
    .bind(portKey.keyId, portKey.publicJwk)
    .run();
  await env.DB.exec(
    `INSERT INTO console_views (id, account, repositories, expires_at) VALUES ('view-of-test', 'acme', '["acme/app"]', ${NOW + 600_000})`,
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  forgetAccessKeys();
  checked.length = 0;
  await env.DB.exec("DELETE FROM claude_api_keys");
  await env.DB.exec("DELETE FROM issue_label_runs");
  await env.DB.exec("DELETE FROM label_reviews");
  await env.DB.exec("DELETE FROM fire_port_keys");
  await env.DB.exec("DELETE FROM console_views");
});

describe("Claude API のキーの登録", () => {
  it("D1 に暗号で入り、本体の Worker だけが開ける。応答・D1・ログにキーが出ない", async () => {
    const logs = (["log", "warn", "error", "info", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const saved = await register(` ${API_KEY}\n`);
    expect(saved.status).toBe(200);
    const shown = await call("GET");
    const seen = [
      await saved.text(),
      await shown.clone().text(),
      JSON.stringify(await env.DB.prepare("SELECT * FROM claude_api_keys").first()),
      JSON.stringify(logs.map((log) => log.mock.calls)),
    ].join("");
    expect(seen).not.toContain(API_KEY);
    expect(await shown.json()).toEqual({
      admin: true,
      ready: true,
      key: { key_tail: "QX77", updated_at: NOW, updated_by: "boss", current: true },
      runs: [],
      opinions: [],
    });
    expect(await opened()).toBe(API_KEY);
  });

  it("別のアカウントの行に写した暗号文・別の鍵では開かない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await register(API_KEY);
    expect(await opened("acme", (await newKey()).privateJwk), "別の鍵").toBeNull();
    expect(await opened("acme", ""), "鍵を置いていない").toBeNull();
    await env.DB.exec("UPDATE claude_api_keys SET account = 'other'");
    expect(await opened("other"), "写した行").toBeNull();
    expect(await opened(), "行が無い").toBeNull();
  });

  it("管理しない人は見るだけ。入れないアカウント・画面の外からの要求は断る", async () => {
    await register(API_KEY);
    checked.length = 0;
    const member = { login: "dev-a" };
    expect((await register(API_KEY, member)).status).toBe(403);
    expect((await call("DELETE", member)).status).toBe(403);
    expect(await (await call("GET", member)).json()).toMatchObject({ admin: false });
    expect((await call("GET", { accounts: ["elsewhere"] })).status).toBe(403);
    expect((await register(API_KEY, { own: false })).status).toBe(403);
    expect(checked, "断る要求では、Claude API に聞かない").toEqual([]);
    expect(await opened()).toBe(API_KEY);
  });

  it("形の合わない・断られた・確かめられないキーは置かず、前のキーを残す", async () => {
    await register(API_KEY);
    checked.length = 0;
    expect((await register("not a key")).status, "形").toBe(400);
    expect(checked, "形が違えば送らない").toEqual([]);
    const refused = await register("sk-ant-test-refused-0000000");
    expect(refused.status, "断られた").toBe(400);
    expect(await refused.text()).not.toContain("sk-ant");
    expect((await register("sk-ant-test-down-0000000000")).status, "確かめられない").toBe(502);
    expect(await opened()).toBe(API_KEY);
  });

  it("本体の Worker が公開鍵を置いていないアカウントには、Claude API に聞かずに断る", async () => {
    await env.DB.exec("DELETE FROM fire_port_keys");
    expect((await register(API_KEY)).status).toBe(409);
    expect(checked).toEqual([]);
  });

  it("消せる。鍵が替わったキーは current が false になる", async () => {
    await register(API_KEY);
    await env.DB.exec("UPDATE claude_api_keys SET key_id = 'old'");
    expect(await (await call("GET")).json()).toMatchObject({ key: { current: false } });
    expect(await (await call("DELETE")).json()).toEqual({ removed: 1 });
    expect(await (await call("GET")).json()).toMatchObject({ key: null });
  });

  it("最近のラベル付けは、そのアカウントの、本人が GitHub で見られるリポジトリの分だけを出す", async () => {
    for (const repository of ["Acme/app", "Acme/secret", "other/app"]) {
      await env.DB.prepare(
        "INSERT INTO issue_label_runs (repository, issue, result, updated_at) VALUES (?, 7, 'bad-key', 1)",
      )
        .bind(repository)
        .run();
      await env.DB.prepare(
        "INSERT INTO label_reviews (repository, issue, run, result, refined, adopted, updated_at) VALUES (?, 7, 1, 'no-key', '', '', 1)",
      )
        .bind(repository)
        .run();
    }
    const shown = await (await call("GET")).json<{ runs: unknown[]; opinions: unknown[] }>();
    expect(shown.opinions).toMatchObject([{ repository: "Acme/app", issue: 7, result: "no-key" }]);
    expect(shown.runs).toMatchObject([{ repository: "Acme/app", issue: 7, result: "bad-key" }]);
  });

  it("表がまだ無い D1 では、理由を出して閉じる", async () => {
    await env.DB.exec("ALTER TABLE claude_api_keys RENAME TO claude_api_keys_later");
    try {
      expect((await call("GET")).status).toBe(503);
      expect((await register(API_KEY)).status).toBe(503);
      expect((await call("DELETE")).status).toBe(503);
    } finally {
      await env.DB.exec("ALTER TABLE claude_api_keys_later RENAME TO claude_api_keys");
    }
  });
});
