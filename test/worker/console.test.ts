/**
 * 管理画面の Worker（src/console/）。Access の印の検証・GitHub でのログイン・口の API
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { forgetAccessKeys } from "../../src/console/access.ts";
import { MANIFEST_PERMISSIONS } from "../../src/console/core/manifest.ts";
import consoleWorker, { type ConsoleEnv, handleConsole } from "../../src/console/worker.ts";
import { candidatePorts, portOf } from "../../src/dispatch/core/ports.ts";
import { privatePortKey } from "../../src/dispatch/port-crypto.ts";
import { portBookOf } from "../../src/dispatch/ports.ts";
import { forgetStoredApps, withStoredApp } from "../../src/dispatch/stored-app.ts";
import { withStoredPorts } from "../../src/dispatch/stored-ports.ts";
import { WEBHOOK_EVENTS } from "../../src/repository/core/provision.ts";

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "aud-of-console";
const HOST = "https://console.example";
const NOW = 1_800_000_000_000;
const TOKEN = "test-console-token-not-real-QX42";
const FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_test/fire";
const REPOSITORY = "Acme/app";
const B64 = { alphabet: "base64url", omitPadding: true } as const;
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

const b64 = (value: unknown): string =>
  new TextEncoder().encode(JSON.stringify(value)).toBase64(B64);

type Signer = { kid: string; key: CryptoKey; jwk: JsonWebKey };
async function signer(kid: string): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey(
    { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { kid, key: pair.privateKey, jwk: { ...jwk, kid } as JsonWebKey };
}

async function accessToken(
  by: Signer,
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): Promise<string> {
  const signed = `${b64({ alg: "RS256", kid: by.kid, ...header })}.${b64({
    iss: TEAM,
    aud: [AUD],
    exp: NOW / 1000 + 600,
    nbf: NOW / 1000 - 10,
    sub: "access-user-a",
    email: "a@example.invalid",
    ...claims,
  })}`;
  const mac = await crypto.subtle.sign(RS256, by.key, new TextEncoder().encode(signed));
  return `${signed}.${new Uint8Array(mac).toBase64(B64)}`;
}

let team: Signer;
let stranger: Signer;
let portKey: { privateJwk: string; publicJwk: string; keyId: string };

beforeAll(async () => {
  team = await signer("team-key-1");
  stranger = await signer("team-key-1");
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSA-OAEP",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["encrypt", "decrypt"],
  )) as CryptoKeyPair;
  const privateJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
  const own = await privatePortKey(privateJwk);
  portKey = { privateJwk, publicJwk: own!.publicJwk, keyId: own!.keyId };
});

/** GitHub の人（code ごと）: ログイン名と、入れるインストール先（users は、そのうち個人のアカウント） */
const PEOPLE: Record<string, { login: string; accounts: string[]; users?: string[] }> = {
  // 個人のアカウント acme のリポジトリの共同作業者。GitHub は、この人にも acme のインストール先を返す
  "code-helper": { login: "helper", accounts: ["Acme", "Helper"], users: ["Acme", "Helper"] },
  "code-broken": { login: "broken", accounts: [] },
  "code-a": { login: "Dev-A", accounts: ["Acme"] },
  "code-b": { login: "dev-b", accounts: ["Acme"] },
  "code-admin": { login: "boss", accounts: ["Acme", "other"] },
  "code-admin-narrow": { login: "boss", accounts: ["Acme"] },
  "code-outsider": { login: "outsider", accounts: ["elsewhere"] },
};

/** App Manifest の code と、GitHub が返す App の値（作り物） */
const APP_PEM =
  "-----BEGIN RSA PRIVATE KEY-----\ntest-not-a-real-key\n-----END RSA PRIVATE KEY-----";
const created = (owner: string) => ({
  id: 777,
  slug: "factory-acme",
  owner: { login: owner },
  pem: APP_PEM,
  webhook_secret: "test-hook-secret-M9",
  client_id: "Iv1.acme",
  client_secret: "test-acme-client-secret",
});
const MANIFEST_CODES: Record<string, unknown> = {
  "mcode-acme": created("Acme"),
  "mcode-wrong": created("someone-else"),
  "mcode-partial": { ...created("Acme"), pem: "" },
};
/** code をトークンに換える要求が持っていた、App のクライアントの値 */
const exchanges: { client_id: string; client_secret: string }[] = [];

const asked: string[] = [];

function tokenFor(init: RequestInit | undefined): Response {
  const { code, ...client } = JSON.parse(String(init?.body)) as {
    code: string;
    client_id: string;
    client_secret: string;
  };
  exchanges.push({ client_id: client.client_id, client_secret: client.client_secret });
  return Response.json(code in PEOPLE ? { access_token: `gh-${code}` } : {});
}

function converted(code: string): Response {
  const body = MANIFEST_CODES[code];
  return body === undefined
    ? Response.json({}, { status: 404 })
    : Response.json(body, { status: 201 });
}

/** トークンの持ち主として読む GitHub の API */
function asPerson(url: string, init: RequestInit | undefined): Response {
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const person = PEOPLE[auth.replace("Bearer gh-", "")];
  if (person === undefined) return Response.json({}, { status: 401 });
  if (url === "https://api.github.com/user") return Response.json({ login: person.login });
  if (!url.startsWith("https://api.github.com/user/installations?")) {
    return Response.json({}, { status: 404 });
  }
  if (person.login === "broken") return Response.json({}, { status: 503 });
  const users = person.users ?? [];
  return Response.json({
    installations: person.accounts.map((a) => ({
      account: { login: a, type: users.includes(a) ? "User" : "Organization" },
    })),
  });
}

function answer(url: string, init: RequestInit | undefined): Response {
  if (url === `${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [team.jwk] });
  if (url === "https://github.com/login/oauth/access_token") return tokenFor(init);
  const manifest = /^https:\/\/api\.github\.com\/app-manifests\/([^/]+)\/conversions$/u.exec(url);
  if (manifest !== null && init?.method === "POST") return converted(manifest[1] ?? "");
  return asPerson(url, init);
}

const outside = ((input: RequestInfo | URL, init?: RequestInit) => {
  // 実行環境が受けない init（redirect: "error" など）は、偽の fetch でも落とす
  void new Request(input, init);
  const url = String(input);
  asked.push(url);
  return Promise.resolve(answer(url, init));
}) as typeof fetch;

const consoleEnv = (over: Partial<ConsoleEnv> = {}): ConsoleEnv => ({
  DB: env.DB,
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  CONSOLE_SESSION_KEY: "k".repeat(48),
  CONSOLE_ADMINS: "Boss",
  GITHUB_APP_CLIENT_ID: "Iv1.test",
  GITHUB_APP_CLIENT_SECRET: "test-client-secret",
  ...over,
});

type Call = {
  method?: string;
  token?: string | null;
  cookie?: string;
  body?: unknown;
  headers?: Record<string, string>;
  env?: ConsoleEnv;
  now?: number;
};

async function call(path: string, c: Call = {}): Promise<Response> {
  const token = c.token === undefined ? await accessToken(team) : c.token;
  const headers = new Headers(c.headers);
  if (token !== null) headers.set("cf-access-jwt-assertion", token);
  if (c.cookie !== undefined) headers.set("cookie", c.cookie);
  const write = c.method !== undefined && c.method !== "GET";
  if (write && !headers.has("x-factory-console") && c.headers === undefined) {
    headers.set("x-factory-console", "1");
  }
  const request = new Request(`${HOST}${path}`, {
    method: c.method ?? "GET",
    headers,
    ...(c.body === undefined ? {} : { body: JSON.stringify(c.body) }),
  });
  return handleConsole(request, c.env ?? consoleEnv(), { fetch: outside, now: () => c.now ?? NOW });
}

const cookiePair = (response: Response, name: string): string => {
  const found = response.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return (found ?? "").split(";")[0] ?? "";
};

/** Access を通り、GitHub でログインした人の Cookie と Access の印 */
async function signIn(
  code: string,
  sub = `access-${code}`,
  again: { account?: string; cookie?: string; now?: number } = {},
) {
  const now = again.now ?? NOW;
  const token = await accessToken(team, { sub, exp: now / 1000 + 600 });
  const query = again.account === undefined ? "" : `?account=${again.account}`;
  const start = await call(`/auth/login${query}`, { token, now });
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
  const cookies = [cookiePair(start, "__Host-factory-console-state"), again.cookie ?? ""];
  const done = await call(`/auth/callback?code=${code}&state=${state}`, {
    token,
    now,
    cookie: cookies.filter(Boolean).join("; "),
  });
  return { token, cookie: cookiePair(done, "__Host-factory-console"), status: done.status };
}

const PORTS = "/api/accounts/acme/ports";

const port = (over: Record<string, unknown> = {}) => ({
  repository: "acme/app",
  kind: "",
  slot: 0,
  url: FIRE_URL,
  token: TOKEN,
  ...over,
});

async function seed(): Promise<void> {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'shadow', '{}', 0)",
  )
    .bind(REPOSITORY)
    .run();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO fire_port_keys (account, key_id, public_jwk, updated_at) VALUES ('acme', ?, ?, 0)",
  )
    .bind(portKey.keyId, portKey.publicJwk)
    .run();
}

afterEach(async () => {
  vi.restoreAllMocks();
  forgetAccessKeys();
  asked.length = 0;
  exchanges.length = 0;
  await env.DB.exec("DELETE FROM github_apps");
  await env.DB.exec("DELETE FROM fire_ports");
  await env.DB.exec("DELETE FROM fire_port_keys");
  await env.DB.exec("DELETE FROM worker_status");
  await env.DB.exec("DELETE FROM repository_mode_changes");
  await env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(REPOSITORY).run();
});

describe("Cloudflare Access の印", () => {
  it("印の無い・署名の合わない・aud の違う・期限の切れた・発行元の違う・方式の違う要求は断る", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const refused = async (token: string | null) => (await call("/api/me", { token })).status;
    expect(await refused(null), "印が無い").toBe(401);
    expect(await refused("a.b.c"), "形が合わない").toBe(401);
    expect(await refused(await accessToken(stranger)), "よその鍵の署名").toBe(401);
    expect(await refused(await accessToken(team, { aud: ["another-app"] })), "aud").toBe(401);
    expect(await refused(await accessToken(team, { exp: NOW / 1000 - 1 })), "期限").toBe(401);
    expect(await refused(await accessToken(team, { nbf: NOW / 1000 + 3600 })), "まだ").toBe(401);
    expect(
      await refused(await accessToken(team, { iss: "https://evil.cloudflareaccess.com" })),
      "発行元",
    ).toBe(401);
    expect(await refused(await accessToken(team, { sub: "" })), "人でない印").toBe(401);
    expect(await refused(await accessToken(team, {}, { alg: "none" })), "方式").toBe(401);
    const tampered = (await accessToken(team)).split(".");
    tampered[1] = b64({ iss: TEAM, aud: [AUD], exp: NOW / 1000 + 600, sub: "someone-else" });
    expect(await refused(tampered.join(".")), "中身の書き換え").toBe(401);
  });

  it("印が通っても、GitHub でログインしていなければ API は使えない", async () => {
    const response = await call("/api/me");
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ login: "/auth/login" });
  });

  it("設定（チームのドメイン・AUD・控えの鍵）が足りなければ、開けずに閉じる", async () => {
    for (const over of [
      { ACCESS_AUD: "" },
      { ACCESS_TEAM_DOMAIN: "https://example.com" },
      { CONSOLE_SESSION_KEY: "short" },
    ]) {
      expect((await call("/api/me", { env: consoleEnv(over) })).status).toBe(503);
    }
    expect(asked, "外へ聞かない").toEqual([]);
    const bare = await consoleWorker.fetch(new Request(`${HOST}/api/me`), { DB: env.DB });
    expect(bare.status, "何も置いていない配り").toBe(503);
  });

  it("公開鍵は覚えて使い回す", async () => {
    await call("/api/me");
    await call("/api/me");
    expect(asked.filter((u) => u.endsWith("/certs"))).toHaveLength(1);
  });
});

describe("GitHub でのログイン", () => {
  it("ログインすると、名前と、入れるアカウント（App のインストール先。小文字）が分かる", async () => {
    const a = await signIn("code-a");
    expect(a.status).toBe(302);
    const me = await call("/api/me", a);
    expect(await me.json()).toEqual({ login: "Dev-A", accounts: ["acme"] });
    expect(a.cookie, "控えに GitHub のトークンを入れない").not.toContain("gh-code-a");
  });

  it("個人のアカウントは本人だけ（共同作業者は、インストール先に載っていても入れない）", async () => {
    await seed();
    const helper = await signIn("code-helper");
    expect(await (await call("/api/me", helper)).json()).toEqual({
      login: "helper",
      accounts: ["helper"],
    });
    expect((await call(PORTS, helper)).status, "一覧").toBe(403);
    expect((await call(PORTS, { ...helper, method: "PUT", body: port() })).status, "登録").toBe(
      403,
    );
    expect(
      (
        await call(PORTS, {
          ...helper,
          method: "DELETE",
          body: { repository: "acme/app", kind: "", slot: 0 },
        })
      ).status,
      "削除",
    ).toBe(403);
  });

  it("インストール先を読めなければ、ログインは成り立たない（空の控えを残さない）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = await signIn("code-broken");
    expect(broken.status).toBe(502);
    expect(broken.cookie).toBe("");
  });

  it("始めたブラウザと違う state・知らない code は断る", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const token = await accessToken(team);
    const start = await call("/auth/login", { token });
    const cookie = cookiePair(start, "__Host-factory-console-state");
    expect((await call("/auth/callback?code=code-a&state=forged", { token, cookie })).status).toBe(
      400,
    );
    const state = cookie.split("=")[1];
    expect(
      (await call(`/auth/callback?code=code-a&state=${state}`, { token })).status,
      "Cookie が無い",
    ).toBe(400);
    expect(
      (await call(`/auth/callback?code=unknown&state=${state}`, { token, cookie })).status,
    ).toBe(502);
  });

  it("控えは、Access の人が替わる・期限が過ぎる・書き換えると使えない", async () => {
    const a = await signIn("code-a");
    const other = await accessToken(team, { sub: "access-someone-else" });
    expect((await call("/api/me", { ...a, token: other })).status, "Access の人が違う").toBe(401);
    const later = NOW + 9 * 60 * 60 * 1000;
    const fresh = await accessToken(team, { sub: "access-code-a", exp: later / 1000 + 600 });
    expect((await call("/api/me", { ...a, token: fresh, now: later })).status, "期限").toBe(401);
    const [body, mac] = a.cookie.split("=")[1]!.split(".");
    const forged = b64({ login: "boss", accounts: ["acme"], sub: "access-code-a", exp: NOW * 2 });
    expect(
      (await call("/api/me", { ...a, cookie: `__Host-factory-console=${forged}.${mac}` })).status,
      "書き換え",
    ).toBe(401);
    expect(body).not.toBe(forged);
  });
});

describe("口の API", () => {
  it("登録した口は、D1 に暗号で入り、秘密鍵を持つ係の Worker が開けて使う。応答・D1・記録にトークンが出ない", async () => {
    const logs = ["log", "warn", "error", "info"].map((level) =>
      vi.spyOn(console, level as "log").mockImplementation(() => undefined),
    );
    await seed();
    const a = await signIn("code-a");
    const saved = await call(PORTS, { ...a, method: "PUT", body: port({ label: "team-a" }) });
    expect(saved.status).toBe(200);
    const listed = await call(PORTS, a);
    const text = `${await saved.text()}${await listed.clone().text()}`;
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(FIRE_URL);
    expect(await listed.json()).toMatchObject({
      login: "dev-a",
      admin: false,
      ready: true,
      repositories: [REPOSITORY],
      registered: true,
      without: [],
      ports: [
        {
          login: "dev-a",
          repository: REPOSITORY.toLowerCase(),
          kind: "",
          slot: 0,
          label: "team-a",
          token_tail: TOKEN.slice(-4),
          updated_at: NOW,
          current: true,
        },
      ],
    });
    const row = JSON.stringify(await env.DB.prepare("SELECT * FROM fire_ports").first());
    expect(row).not.toContain(TOKEN);
    expect(row).not.toContain(FIRE_URL);
    expect(logs.flatMap((l) => l.mock.calls.flat()).join("\n")).not.toContain(TOKEN);

    const worker = {
      ...env,
      GITHUB_REPOSITORY: REPOSITORY,
      directorName: REPOSITORY,
      FIRE_PORTS_PRIVATE_KEY: portKey.privateJwk,
    } as unknown as Env;
    const book = portBookOf(await withStoredPorts(worker));
    expect(candidatePorts("Dev-A", "implement", book)).toEqual(["login:dev-a"]);
    expect(portOf("login:dev-a", book)).toEqual({ url: FIRE_URL, token: TOKEN });
  });

  it("人は、ほかの人の口を読めず、消せない。管理する人は、見て消せる", async () => {
    await seed();
    const a = await signIn("code-a");
    const b = await signIn("code-b");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    expect(((await (await call(PORTS, b)).json()) as { ports: unknown[] }).ports).toEqual([]);
    const place = { repository: "acme/app", kind: "", slot: 0 };
    const denied = await call(PORTS, {
      ...b,
      method: "DELETE",
      body: { ...place, login: "dev-a" },
    });
    expect(denied.status).toBe(403);
    // 自分の口として消しても、ほかの人の行には当たらない
    const own = await call(PORTS, { ...b, method: "DELETE", body: place });
    expect(await own.json()).toEqual({ removed: 0 });

    const boss = await signIn("code-admin");
    const seen = (await (await call(PORTS, boss)).json()) as {
      admin: boolean;
      ports: unknown[];
      registered: boolean;
      without: string[];
    };
    expect(seen.admin).toBe(true);
    expect(
      [seen.registered, seen.without],
      "ほかの人の口は自分の口に数えない。登録の無い人は環境の値の口で動くので、口の無いリポジトリを出さない",
    ).toEqual([false, []]);
    expect(seen.ports).toHaveLength(1);
    const removed = await call(PORTS, {
      ...boss,
      method: "DELETE",
      body: { ...place, login: "Dev-A" },
    });
    expect(await removed.json()).toEqual({ removed: 1 });
  });

  it("書くのは自分の口だけ（中身に人の名前を書いても、ログインした人の口になる）", async () => {
    await seed();
    const b = await signIn("code-b");
    await call(PORTS, { ...b, method: "PUT", body: { ...port(), login: "dev-a" } });
    const rows = await env.DB.prepare("SELECT login, updated_by FROM fire_ports").all();
    expect(rows.results).toEqual([{ login: "dev-b", updated_by: "dev-b" }]);
  });

  it("入れないアカウント・App の無いアカウントの口には触れない", async () => {
    await seed();
    const outsider = await signIn("code-outsider");
    expect((await call(PORTS, outsider)).status).toBe(403);
    expect((await call(PORTS, { ...outsider, method: "PUT", body: port() })).status).toBe(403);
    const boss = await signIn("code-admin");
    const elsewhere = await call("/api/accounts/other/ports", {
      ...boss,
      method: "PUT",
      body: port(),
    });
    expect(elsewhere.status, "ほかのアカウントのリポジトリ").toBe(400);
  });

  it("画面のヘッダの無い書き込み・ほかの送り元からの書き込みは断る", async () => {
    await seed();
    const a = await signIn("code-a");
    const bare = await call(PORTS, { ...a, method: "PUT", body: port(), headers: {} });
    expect(bare.status).toBe(403);
    const cross = await call(PORTS, {
      ...a,
      method: "PUT",
      body: port(),
      headers: { "x-factory-console": "1", origin: "https://evil.example" },
    });
    expect(cross.status).toBe(403);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM fire_ports").first())?.["n"]).toBe(0);
  });

  it("許していないホストの URL・見ていないリポジトリ・形の合わない中身は断る", async () => {
    await seed();
    const a = await signIn("code-a");
    const put = async (body: unknown) => (await call(PORTS, { ...a, method: "PUT", body })).status;
    expect(await put(port({ url: "https://evil.example/fire" }))).toBe(400);
    expect(await put(port({ url: "http://api.anthropic.com/x" }))).toBe(400);
    expect(await put(port({ url: `${FIRE_URL}?to=https://evil.example` }))).toBe(400);
    expect(await put(port({ repository: "acme/unknown" }))).toBe(400);
    expect(await put(port({ kind: "review" }))).toBe(400);
    expect(await put(port({ slot: -1 }))).toBe(400);
    expect(await put(port({ token: "has space in it" }))).toBe(400);
    expect(await put(port({ label: "bad label!" }))).toBe(400);
    expect(await put([port()])).toBe(400);
    expect(await put(port())).toBe(200);
  });

  it("係が鍵を置いていないアカウントには登録できない（理由を返す）", async () => {
    await seed();
    await env.DB.exec("DELETE FROM fire_port_keys");
    const a = await signIn("code-a");
    expect((await call(PORTS, { ...a, method: "PUT", body: port() })).status).toBe(409);
    expect(await (await call(PORTS, a)).json()).toMatchObject({ ready: false });
  });

  it("鍵を替えた後の、前の鍵の口は、登録し直しが要ると分かる", async () => {
    await seed();
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    await env.DB.exec("UPDATE fire_ports SET key_id = 'before-rotation'");
    const listed = (await (await call(PORTS, a)).json()) as { ports: { current: boolean }[] };
    expect(listed.ports.map((p) => p.current)).toEqual([false]);
  });
});

describe("画面", () => {
  it("Access を通った人に、1 枚の画面を返す（外のスクリプトを動かさない。登録済みのトークンは入らない）", async () => {
    await seed();
    const a = await signIn("code-a");
    await call("/api/accounts/acme/ports", { ...a, method: "PUT", body: port() });
    const page = await call("/", a);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    const nonce = /script-src 'nonce-([^']+)'/u.exec(csp)?.[1];
    const html = await page.text();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).not.toContain(TOKEN);
    expect((await call("/", { token: null })).status, "Access の印が無い").toBe(401);
  });

  it("口を登録した人には、自分の口が無いリポジトリを出す。結果の無い起動は、無いまま返す", async () => {
    await seed();
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('Acme/Second', 'shadow', '{}', 0)",
    ).run();
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    await env.DB.prepare(
      `INSERT INTO routine_fire_attempts (id, issue, run, job, result, http_status, called_at, port, repository)
       VALUES ('c-9', 1, 1, 'implement', NULL, NULL, ?, 'login:dev-a', ?)`,
    )
      .bind(NOW + 1000, REPOSITORY)
      .run();
    const listed = (await (await call(PORTS, a)).json()) as {
      registered: boolean;
      without: string[];
      ports: { last: unknown }[];
    };
    expect([listed.registered, listed.without]).toEqual([true, ["Acme/Second"]]);
    expect(listed.ports.map((p) => p.last)).toEqual([
      { result: null, http_status: null, called_at: NOW + 1000 },
    ]);
    await env.DB.exec("DELETE FROM routine_fire_attempts WHERE id = 'c-9'");
    await env.DB.exec("DELETE FROM repositories WHERE repository = 'Acme/Second'");
  });

  it("口ごとに、最後の起動の結果を出す（ほかの人の口・ほかのリポジトリ・登録より前の起動は混ぜない）", async () => {
    await seed();
    const a = await signIn("code-a");
    await call("/api/accounts/acme/ports", { ...a, method: "PUT", body: port() });
    await call("/api/accounts/acme/ports", {
      ...a,
      method: "PUT",
      body: port({ kind: "refine", slot: 1 }),
    });
    const attempt = (
      id: string,
      at: { repository: string; name: string },
      result: string,
      ms: number,
    ) =>
      env.DB.prepare(
        `INSERT INTO routine_fire_attempts (id, issue, run, job, result, http_status, called_at, port, repository)
         VALUES (?, 1, 1, 'implement', ?, ?, ?, ?, ?)`,
      )
        .bind(id, result, result === "fired" ? 200 : 401, ms, at.name, at.repository)
        .run();
    const mine = { repository: REPOSITORY, name: "login:dev-a" };
    await attempt("c-1", mine, "fired", NOW + 1000);
    await attempt("c-2", mine, "fatal", NOW + 2000);
    await attempt("c-3", { ...mine, name: "login:dev-b" }, "fired", NOW + 2500);
    await attempt("c-5", { ...mine, name: "login:dev-a/refine#2" }, "fired", NOW - 1000);
    await attempt(
      "c-4",
      { repository: "acme/other", name: "login:dev-a/refine#2" },
      "fired",
      NOW + 2500,
    );
    const listed = (await (await call("/api/accounts/acme/ports", a)).json()) as {
      ports: { kind: string; last: unknown }[];
    };
    expect(listed.ports.map((p) => [p.kind, p.last])).toEqual([
      ["", { result: "fatal", http_status: 401, called_at: NOW + 2000 }],
      ["refine", null],
    ]);
    await env.DB.exec("DELETE FROM routine_fire_attempts WHERE id LIKE 'c-%'");
  });
});

const MODES = "/api/accounts/acme/repositories";
const READY = { app_missing: [], claim_key: true, otlp_key: true, port_key: true };
const status = (facts: Record<string, unknown>, at = NOW) =>
  env.DB.prepare(
    "INSERT OR REPLACE INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
  )
    .bind(JSON.stringify(facts), at)
    .run();
const modeOf = async () =>
  (
    await env.DB.prepare("SELECT mode FROM repositories WHERE repository = ?")
      .bind(REPOSITORY)
      .first<{ mode: string }>()
  )?.mode;
const put = (who: Call, body: unknown) => call(MODES, { ...who, method: "PUT", body });
const warningsOf = async (response: Response) =>
  ((await response.json()) as { warnings: string[] }).warnings;

describe("リポジトリの動かし方（mode）", () => {
  it("管理する人でなければ、切り替えられない（見ることはできる）", async () => {
    await seed();
    const a = await signIn("code-a");
    const denied = await put(a, { repository: "acme/app", mode: "paused" });
    expect(denied.status).toBe(403);
    expect(await modeOf()).toBe("shadow");
    const seen = (await (await call(MODES, a)).json()) as {
      admin: boolean;
      repositories: unknown[];
    };
    expect(seen.admin).toBe(false);
    expect(seen.repositories).toHaveLength(1);
    const outsider = await signIn("code-outsider");
    expect((await call(MODES, outsider)).status, "入れないアカウント").toBe(403);
  });

  it("live にする前に、気がかり（鍵・口の抜け）を返す。読んだうえでの要求だけを通し、だれがいつ切り替えたかを残す", async () => {
    await seed();
    await status({ ...READY, otlp_key: false });
    const boss = await signIn("code-admin");
    const listed = (await (await call(MODES, boss)).json()) as {
      repositories: { repository: string; mode: string; ports: number; warnings: string[] }[];
    };
    expect(listed.repositories).toMatchObject([
      { repository: REPOSITORY, mode: "shadow", ports: 0 },
    ]);
    expect(listed.repositories[0]?.warnings).toHaveLength(2);

    const first = await put(boss, { repository: "acme/app", mode: "live" });
    expect(first.status).toBe(409);
    const { warnings } = (await first.json()) as { warnings: string[] };
    expect(warnings.join("\n")).toMatch(/OTLP/u);
    expect(warnings.join("\n")).toMatch(/口がありません/u);
    expect(await modeOf(), "まだ切り替えない").toBe("shadow");

    const second = await put(boss, { repository: "acme/app", mode: "live", confirmed: true });
    expect(await second.json()).toEqual({ changed: true, mode: "live" });
    expect(await modeOf()).toBe("live");
    const changes = await env.DB.prepare(
      "SELECT repository, from_mode, to_mode, changed_by, changed_at FROM repository_mode_changes",
    ).all();
    expect(changes.results).toEqual([
      {
        repository: REPOSITORY,
        from_mode: "shadow",
        to_mode: "live",
        changed_by: "boss",
        changed_at: NOW,
      },
    ]);
  });

  it("気がかりが無ければ、そのまま live にする（口を登録してあり、係の様子が新しい）", async () => {
    await seed();
    await status(READY);
    const a = await signIn("code-a");
    await call("/api/accounts/acme/ports", { ...a, method: "PUT", body: port() });
    const boss = await signIn("code-admin");
    expect((await put(boss, { repository: "acme/app", mode: "live" })).status).toBe(200);
    expect(await modeOf()).toBe("live");
  });

  it("係の様子が古い・まだ無いことも、気がかりに出す", async () => {
    await seed();
    const boss = await signIn("code-admin");
    const none = await warningsOf(await put(boss, { repository: "acme/app", mode: "live" }));
    expect(none).toHaveLength(1);
    expect(none[0], "様子を置かない訳（アカウントが分からない）が分かる").toMatch(
      /様子がありません.*App も GITHUB_ACCOUNT も置いていない/u,
    );
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    await status(READY, NOW - 3 * 60 * 60 * 1000);
    const stale = await warningsOf(await put(boss, { repository: "acme/app", mode: "live" }));
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatch(/古い/u);
  });
});

describe("live にする前の気がかりと、切り替えの行き違い", () => {
  it("App の権限が足りない・読めなかったことを、気がかりに出す（鍵があるだけでは通さない）", async () => {
    await seed();
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    const boss = await signIn("code-admin");
    const live = () => put(boss, { repository: "acme/app", mode: "live" });

    await status({ ...READY, app_missing: ["issues:write", "checks:read"] });
    const short = await warningsOf(await live());
    expect(short).toHaveLength(1);
    expect(short[0]).toMatch(/権限が足りません: issues:write、checks:read/u);

    await status({ ...READY, app_missing: null });
    const unread = await warningsOf(await live());
    expect(unread).toHaveLength(1);
    expect(unread[0]).toMatch(/権限を読めませんでした/u);
    expect(await modeOf()).toBe("shadow");
  });

  it("口の気がかり: 係が口を開ける鍵を持たない・登録が無く環境の値にも無い・環境の値にはある", async () => {
    await seed();
    const boss = await signIn("code-admin");
    const live = () => put(boss, { repository: "acme/app", mode: "live" });

    await status(READY);
    expect((await warningsOf(await live()))[0]).toMatch(
      /環境の値にも口が無いので、起動できません/u,
    );
    for (const name of ["env_ports", "default_ports", "default_port"]) {
      await status({ ...READY, [name]: true });
      const inEnv = await warningsOf(await live());
      expect(inEnv, name).toHaveLength(1);
      expect(inEnv[0], name).toMatch(/環境の値に口はありますが.*画面からは分かりません/u);
    }

    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    await status({ ...READY, port_key: false, env_ports: true });
    const locked = await warningsOf(await live());
    expect(locked).toHaveLength(1);
    expect(locked[0]).toMatch(/FIRE_PORTS_PRIVATE_KEY/u);
  });

  it("読んでから書くまでの間に、ほかの人が切り替えたら、書かずに 409 を返す（記録も残さない）", async () => {
    await seed();
    const boss = await signIn("code-admin");
    // 書く直前（batch の前）に、ほかの人の切り替えを挟む
    const raced = {
      prepare: (query: string) => env.DB.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        await env.DB.prepare("UPDATE repositories SET mode = 'live' WHERE repository = ?")
          .bind(REPOSITORY)
          .run();
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    const late = await call(MODES, {
      ...boss,
      method: "PUT",
      body: { repository: "acme/app", mode: "paused" },
      env: consoleEnv({ DB: raced }),
    });
    expect(late.status).toBe(409);
    expect(((await late.json()) as { error: string }).error).toMatch(/ほかの人が切り替えました/u);
    expect(await modeOf(), "先の人の切り替えのまま").toBe("live");
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM repository_mode_changes").first())?.["n"],
    ).toBe(0);
  });

  it("paused・shadow へは、確かめなしですぐ切り替える。同じ mode なら何も残さない", async () => {
    await seed();
    const boss = await signIn("code-admin");
    expect(await (await put(boss, { repository: "Acme/App", mode: "paused" })).json()).toEqual({
      changed: true,
      mode: "paused",
    });
    expect(await modeOf()).toBe("paused");
    expect(await (await put(boss, { repository: "acme/app", mode: "paused" })).json()).toEqual({
      changed: false,
      mode: "paused",
    });
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM repository_mode_changes").first())?.["n"],
    ).toBe(1);
  });

  it("見ていないリポジトリ・ほかのアカウントのリポジトリ・知らない mode は断る", async () => {
    await seed();
    const boss = await signIn("code-admin");
    expect((await put(boss, { repository: "acme/unknown", mode: "paused" })).status).toBe(400);
    expect((await put(boss, { repository: "acme/app", mode: "running" })).status).toBe(400);
    const elsewhere = await call("/api/accounts/other/repositories", {
      ...boss,
      method: "PUT",
      body: { repository: "acme/app", mode: "paused" },
    });
    expect(elsewhere.status).toBe(400);
    expect((await call(MODES, { ...boss, method: "DELETE", body: {} })).status).toBe(405);
    for (const name of ["constructor", "toString", "unknown"]) {
      expect((await call(`/api/accounts/acme/${name}`, boss)).status, name).toBe(404);
    }
    expect(await modeOf()).toBe("shadow");
  });
});

const WORKER = "https://factory-acme.example.workers.dev";
const ready = async (url = WORKER) => {
  await seed();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
  )
    .bind(JSON.stringify({ url }), NOW)
    .run();
};
const ACME: unknown = { account: "Acme" };
const begin = (who: Call, body = ACME) => call("/api/apps", { ...who, method: "PUT", body });
/** GitHub の作成の画面から戻る */
const back = async (who: Call, started: Response, code: string) => {
  const { action } = (await started.clone().json()) as { action: string };
  const state = new URL(action).searchParams.get("state") ?? "";
  const cookie = [who.cookie, cookiePair(started, "__Host-factory-console-app")].join("; ");
  return call(`/app/created?code=${code}&state=${encodeURIComponent(state)}`, { ...who, cookie });
};

describe("GitHub App を作る前の確かめ", () => {
  it("App を置く表がまだ無い D1 では、作成の画面へ送らない（code を使った後で置けないと、秘密鍵を失う）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await ready();
    const boss = await signIn("code-admin");
    await env.DB.exec("ALTER TABLE github_apps RENAME TO github_apps_later");
    try {
      const started = await begin(boss);
      expect(started.status).toBe(503);
      expect(started.headers.get("set-cookie")).toBeNull();
      expect(await started.json()).not.toHaveProperty("manifest");
    } finally {
      await env.DB.exec("ALTER TABLE github_apps_later RENAME TO github_apps");
    }
    expect((await begin(boss)).status).toBe(200);
  });

  it("もう App があるアカウント（画面から作った・係が環境の値の App で動いている）は、確かめてから作る", async () => {
    await ready();
    const boss = await signIn("code-admin");
    const again = { account: "acme", confirmed: true };
    await env.DB.prepare("UPDATE worker_status SET facts = ? WHERE account = 'acme'")
      .bind(JSON.stringify({ url: WORKER, app: true }))
      .run();
    const inEnv = await begin(boss);
    expect(inEnv.status).toBe(409);
    expect(((await inEnv.json()) as { warnings: string[] }).warnings).toEqual([
      expect.stringContaining("環境の値の GitHub App"),
    ]);
    expect((await begin(boss, again)).status).toBe(200);

    expect((await back(boss, await begin(boss, again), "mcode-acme")).status).toBe(302);
    const stored = await begin(boss);
    expect(stored.status).toBe(409);
    expect(stored.headers.get("set-cookie")).toBeNull();
    expect(((await stored.json()) as { warnings: string[] }).warnings).toEqual([
      expect.stringContaining("factory-acme"),
    ]);
    expect((await begin(boss, again)).status).toBe(200);
  });
});

describe("GitHub App を作る（App Manifest）", () => {
  const row = () => env.DB.prepare("SELECT * FROM github_apps WHERE account = 'acme'").first();

  it("管理する人でなければ、作れない（作成の画面へ送る中身も、戻りの道も）", async () => {
    await ready();
    const a = await signIn("code-a");
    expect((await begin(a)).status).toBe(403);
    const boss = await signIn("code-admin");
    const started = await begin(boss);
    expect((await back(a, started, "mcode-acme")).status).toBe(403);
    expect(await row()).toBeNull();
    expect(await (await call("/api/apps", a)).json()).toEqual({ admin: false, apps: [] });
  });

  it("作成の画面へ送る中身は、係の Worker の URL・権限・出来事を持つ、非公開の App の manifest", async () => {
    await ready();
    const boss = await signIn("code-admin");
    const started = await begin(boss);
    expect(started.status).toBe(200);
    const { action, manifest } = (await started.json()) as { action: string; manifest: string };
    expect(action).toMatch(
      /^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=/u,
    );
    expect(JSON.parse(manifest)).toEqual({
      name: "factory-acme",
      url: HOST,
      hook_attributes: { url: `${WORKER}/github`, active: true },
      redirect_url: `${HOST}/app/created`,
      callback_urls: [`${HOST}/auth/callback`],
      public: false,
      default_permissions: MANIFEST_PERMISSIONS,
      default_events: WEBHOOK_EVENTS,
      request_oauth_on_install: false,
    });
    const personal = await begin(boss, { account: "acme", personal: true });
    expect(((await personal.json()) as { action: string }).action).toMatch(
      /^https:\/\/github\.com\/settings\/apps\/new\?state=/u,
    );
  });

  it("係の Worker が公開鍵と URL を置いていないアカウント・形の合わない名前・https でない URL は断る", async () => {
    const boss = await signIn("code-admin");
    expect((await begin(boss)).status, "様子も公開鍵も無い").toBe(409);
    await ready("http://factory-acme.example.workers.dev");
    expect((await begin(boss)).status, "https でない").toBe(409);
    await ready();
    expect((await begin(boss, { account: "acme/../x" })).status).toBe(400);
    expect((await begin(boss, { account: "other" })).status, "ほかのアカウント").toBe(409);
    expect(
      (await call("/api/apps", { ...boss, method: "PUT", body: {}, headers: {} })).status,
    ).toBe(403);
  });

  it("戻った code を App の値に換え、暗号にして D1 に置く。秘密鍵・Webhook の秘密の値・Client secret は、応答・D1・記録に生で出ない", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await ready();
    const boss = await signIn("code-admin");
    const done = await back(boss, await begin(boss), "mcode-acme");
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toBe(
      "https://github.com/apps/factory-acme/installations/new",
    );
    const stored = await row();
    expect(stored).toMatchObject({
      app_id: 777,
      slug: "factory-acme",
      client_id: "Iv1.acme",
      updated_by: "boss",
    });
    const seen = [
      JSON.stringify(stored),
      await done.text(),
      logged.mock.calls.flat().join("\n"),
    ].join("\n");
    for (const secret of [
      "test-not-a-real-key",
      "test-hook-secret-M9",
      "test-acme-client-secret",
    ]) {
      expect(seen).not.toContain(secret);
    }

    // 係の Worker（秘密鍵を持つ）は、開けて使える
    const worker = {
      ...env,
      GITHUB_ACCOUNT: "acme",
      FIRE_PORTS_PRIVATE_KEY: portKey.privateJwk,
    } as unknown as Env;
    forgetStoredApps();
    expect(await withStoredApp(worker)).toMatchObject({
      GITHUB_APP_ID: "777",
      GITHUB_APP_PRIVATE_KEY: APP_PEM,
      GITHUB_WEBHOOK_SECRET: "test-hook-secret-M9",
    });
    const listed = (await (await call("/api/apps", boss)).json()) as { apps: unknown[] };
    expect(listed.apps).toEqual([
      { account: "acme", app_id: 777, slug: "factory-acme", updated_at: NOW, updated_by: "boss" },
    ]);
  });

  it("始めたブラウザでない戻り・別のアカウントにできた App・値の欠けた答え・知らない code は、置かない", async () => {
    await ready();
    const boss = await signIn("code-admin");
    const started = await begin(boss);
    const { action } = (await started.clone().json()) as { action: string };
    const state = new URL(action).searchParams.get("state") ?? "";
    const noCookie = await call(`/app/created?code=mcode-acme&state=${state}`, boss);
    expect(noCookie.status).toBe(400);
    expect((await back(boss, started, "mcode-wrong")).status).toBe(409);
    expect((await back(boss, started, "mcode-partial")).status).toBe(502);
    expect((await back(boss, started, "mcode-unknown")).status).toBe(502);
    expect(await row()).toBeNull();
  });

  it("アカウントを名指ししたログインは、そのアカウントの App で確かめ、入れるアカウントを足す", async () => {
    await ready();
    const boss = await signIn("code-admin");
    await back(boss, await begin(boss), "mcode-acme");
    exchanges.length = 0;

    const first = await signIn("code-outsider", "access-x");
    const second = await signIn("code-a", "access-x", { account: "acme", cookie: first.cookie });
    expect(exchanges).toEqual([
      { client_id: "Iv1.test", client_secret: "test-client-secret" },
      { client_id: "Iv1.acme", client_secret: "test-acme-client-secret" },
    ]);
    // 別の人としてログインし直したら、前の人のアカウントは持ち越さない
    expect(await (await call("/api/me", { ...second })).json()).toEqual({
      login: "Dev-A",
      accounts: ["acme"],
    });
    const third = await signIn("code-admin", "access-y", { account: "acme" });
    const again = await signIn("code-admin", "access-y", { cookie: third.cookie });
    expect(
      ((await (await call("/api/me", again)).json()) as { accounts: string[] }).accounts,
    ).toEqual(["acme", "other"]);
  });
});

describe("ログインし直したときの控え", () => {
  it("持ち越したアカウントは、確かめた時から 8 時間を越えて生きない（ログインし直しても延びない）", async () => {
    await seed();
    const hour = 60 * 60 * 1000;
    const first = await signIn("code-admin", "access-y");
    const later = NOW + 7 * hour;
    // 今の GitHub の答えには other が無い（外された）
    const again = await signIn("code-admin-narrow", "access-y", {
      cookie: first.cookie,
      now: later,
    });
    expect(
      ((await (await call("/api/me", { ...again, now: later })).json()) as { accounts: string[] })
        .accounts,
    ).toEqual(["acme", "other"]);
    const past = NOW + 8 * hour + 1;
    const token = await accessToken(team, { sub: "access-y", exp: past / 1000 + 600 });
    expect((await call("/api/me", { ...again, token, now: past })).status).toBe(401);
    // 持ち越しの無いログインは、今から 8 時間
    const alone = await signIn("code-admin-narrow", "access-y", { now: later });
    expect((await call("/api/me", { ...alone, token, now: past })).status).toBe(200);
  });
});
