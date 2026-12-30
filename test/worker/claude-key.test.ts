/**
 * 管理画面での Claude API のキーの登録（src/console/claude-key-api.ts）。鍵・キー・Access の印はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetAccessKeys } from "../../src/console/access.ts";
import { sealSession, SESSION_COOKIE } from "../../src/console/session.ts";
import { type ConsoleEnv, handleConsole } from "../../src/console/worker.ts";
import { claudeKeysOf } from "../../src/dispatch/stored-claude-key.ts";
import { newKey } from "./support/stored-port.ts";

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "aud-of-console";
const NOW = 1_800_000_000_000;
const SESSION_KEY = "k".repeat(48);
const PATH = "https://console.example/api/accounts/acme/claude";
const API_KEY = "sk-ant-test-not-a-real-key-QX77";
const SECOND = "sk-ant-test-not-a-real-key-ZW88";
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
  if (given.startsWith("sk-ant-test-not-a-real-key"))
    return Response.json({ data: [], has_more: false });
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

type Shown = { id: number; current: boolean };
const keys = async () => (await (await call("GET")).json<{ keys: Shown[] }>()).keys;
const remove = (id: number | undefined) => call("DELETE", { body: { id } });

const opened = (account = "acme", privateJwk = portKey.privateJwk) =>
  claudeKeysOf({ DB: env.DB, FIRE_PORTS_PRIVATE_KEY: privateJwk }, account, NOW).then((stored) =>
    stored.map(({ apiKey }) => apiKey),
  );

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
  await env.DB.exec("DELETE FROM claude_keys");
  await env.DB.exec("DELETE FROM claude_api_keys");
  await env.DB.exec("DELETE FROM issue_label_runs");
  await env.DB.exec("DELETE FROM label_reviews");
  await env.DB.exec("DELETE FROM fire_port_keys");
  await env.DB.exec("DELETE FROM console_views");
});

describe("最近のラベル付けの記録", () => {
  it("そのアカウントの、本人が GitHub で見られるリポジトリの分だけを出す", async () => {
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

  it("リポジトリごとに新しい 10 件を出す（動きの多いリポジトリに、ほかの分を押し出させない）", async () => {
    await env.DB.exec(
      `UPDATE console_views SET repositories = '["acme/app","acme/quiet"]' WHERE id = 'view-of-test'`,
    );
    const runs = env.DB.prepare(
      "INSERT INTO issue_label_runs (repository, issue, result, updated_at) VALUES (?, ?, 'bad-key', ?)",
    );
    const reviews = env.DB.prepare(
      "INSERT INTO label_reviews (repository, issue, run, result, refined, adopted, updated_at) VALUES (?, ?, 1, 'no-key', '', '', ?)",
    );
    const busy = Array.from({ length: 12 }, (_, i) => ["Acme/app", i + 1, 100 + i] as const);
    const rows = [["Acme/quiet", 7, 1] as const, ...busy];
    await env.DB.batch(rows.flatMap((row) => [runs.bind(...row), reviews.bind(...row)]));
    type Listed = { repository: string; issue: number }[];
    const shown = await (await call("GET")).json<{ runs: Listed; opinions: Listed }>();
    const newest = Array.from({ length: 10 }, (_, i) => `Acme/app#${12 - i}`);
    for (const list of [shown.runs, shown.opinions]) {
      expect(list.map((r) => `${r.repository}#${r.issue}`)).toEqual([...newest, "Acme/quiet#7"]);
    }
  });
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
      JSON.stringify(await env.DB.prepare("SELECT * FROM claude_keys").first()),
      JSON.stringify(logs.map((log) => log.mock.calls)),
    ].join("");
    expect(seen).not.toContain(API_KEY);
    expect(await shown.json()).toEqual({
      admin: true,
      ready: true,
      keys: [
        {
          id: expect.any(Number),
          key_tail: "QX77",
          updated_at: NOW,
          updated_by: "boss",
          current: true,
          used_at: null,
          failure: null,
          failed_status: null,
          failed_at: null,
          rest_until: null,
        },
      ],
      runs: [],
      opinions: [],
    });
    expect(await opened()).toEqual([API_KEY]);
  });

  it("別のアカウントの行に写した暗号文・別の鍵では開かない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await register(API_KEY);
    expect(await opened("acme", (await newKey()).privateJwk), "別の鍵").toEqual([]);
    expect(await opened("acme", ""), "鍵を置いていない").toEqual([]);
    await env.DB.exec("UPDATE claude_keys SET account = 'other'");
    expect(await opened("other"), "写した行").toEqual([]);
    expect(await opened(), "行が無い").toEqual([]);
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
    expect(await opened()).toEqual([API_KEY]);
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
    expect(await opened()).toEqual([API_KEY]);
  });

  it("本体の Worker が公開鍵を置いていないアカウントには、Claude API に聞かずに断る", async () => {
    await env.DB.exec("DELETE FROM fire_port_keys");
    expect((await register(API_KEY)).status).toBe(409);
    expect(checked).toEqual([]);
  });

  it("複数登録すると後ろに並び、1 番めを替えられ、選んだものだけ消せる", async () => {
    await register(API_KEY);
    await register(SECOND);
    expect(await opened()).toEqual([API_KEY, SECOND]);
    const [, second] = await keys();
    expect((await call("PUT", { body: { first: second?.id } })).status).toBe(200);
    expect(await opened()).toEqual([SECOND, API_KEY]);
    expect(await (await remove(second?.id)).json()).toEqual({ removed: 1 });
    expect(await opened()).toEqual([API_KEY]);
    expect((await remove(undefined)).status, "どれを消すか無い").toBe(400);
    const member = { login: "dev-a", body: { first: 1 } };
    expect((await call("PUT", member)).status).toBe(403);
  });

  it("別のアカウントのキーは、番号を知っていても消せず、並べ替えられない", async () => {
    await register(API_KEY);
    await env.DB.exec("UPDATE claude_keys SET account = 'other'");
    const id = (await env.DB.prepare("SELECT id FROM claude_keys").first<{ id: number }>())?.id;
    expect(await (await remove(id)).json()).toEqual({ removed: 0 });
    expect(await (await call("PUT", { body: { first: id } })).json()).toEqual({ changed: 0 });
  });

  it("同じキーは 2 つ置かない。鍵が替わって開けないものは、順を変えずに入れ直せる", async () => {
    await register(API_KEY);
    await register(SECOND);
    expect((await register(API_KEY)).status).toBe(409);
    await env.DB.exec("UPDATE claude_keys SET key_id = 'old' WHERE key_tail = 'QX77'");
    expect(await keys()).toMatchObject([{ current: false }, { current: true }]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await opened(), "開けるものだけで続ける").toEqual([SECOND]);
    expect((await register(API_KEY)).status).toBe(200);
    expect(await opened()).toEqual([API_KEY, SECOND]);
  });

  it("5 つまで。いっぱいなら断る", async () => {
    for (const n of [1, 2, 3, 4, 5]) {
      expect((await register(`${API_KEY}-000${n}`)).status).toBe(200);
    }
    expect((await register(`${API_KEY}-0006`)).status).toBe(409);
    expect(await keys()).toHaveLength(5);
  });

  it("表がまだ無い D1 では、理由を出して閉じる", async () => {
    await env.DB.exec("ALTER TABLE claude_keys RENAME TO claude_keys_later");
    try {
      expect((await call("GET")).status).toBe(503);
      expect((await register(API_KEY)).status).toBe(503);
      expect((await remove(1)).status).toBe(503);
    } finally {
      await env.DB.exec("ALTER TABLE claude_keys_later RENAME TO claude_keys");
    }
  });
});

describe("1 つだけ置けたころの表（claude_api_keys）", () => {
  const COLUMNS = "account, key_id, wrapped_key, iv, ciphertext, key_tail, updated_at, updated_by";
  const registerOld = async () => {
    await register(API_KEY);
    await env.DB.exec(
      `INSERT INTO claude_api_keys (${COLUMNS}) SELECT ${COLUMNS} FROM claude_keys`,
    );
  };

  it("登録し直さなくても、マイグレーションの後は 1 番めとして使える", async () => {
    await registerOld();
    await env.DB.exec("DELETE FROM claude_keys");
    const { queries } = env.TEST_MIGRATIONS.find(({ name }) => name.endsWith("_claude_keys.sql"))!;
    await env.DB.prepare(queries.find((sql) => sql.includes("FROM claude_api_keys"))!).run();
    await register(SECOND);
    expect(await opened()).toEqual([API_KEY, SECOND]);
  });

  it("消したキーの暗号文を残さない", async () => {
    await registerOld();
    await remove((await keys())[0]?.id);
    expect(await env.DB.prepare("SELECT * FROM claude_api_keys").first()).toBeNull();
  });
});
