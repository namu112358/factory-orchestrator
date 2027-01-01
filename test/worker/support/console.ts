/**
 * 管理画面の Worker のテストの台（Access の印・偽の GitHub・ログイン）
 */
import { env } from "cloudflare:workers";
import { vi } from "vitest";

import { forgetAccessKeys } from "../../../src/console/access.ts";
import { type ConsoleEnv, handleConsole } from "../../../src/console/worker.ts";
import { newKey } from "./stored-port.ts";

export const TEAM = "https://example-team.cloudflareaccess.com";
export const AUD = "aud-of-console";
export const HOST = "https://console.example";
export const NOW = 1_800_000_000_000;
export const TOKEN = "test-console-token-not-real-QX42";
export const FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_test/fire";
export const REPOSITORY = "Acme/app";
const B64 = { alphabet: "base64url", omitPadding: true } as const;
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

/** 画面（console/src/server.ts）の代わり。どの道で呼ばれたかを返す */
export const screen = vi.fn((request: Request) =>
  Promise.resolve(new Response(new URL(request.url).pathname)),
);

export const b64 = (value: unknown): string =>
  new TextEncoder().encode(JSON.stringify(value)).toBase64(B64);

type Signer = { kid: string; key: CryptoKey; jwk: JsonWebKey };
export async function signer(kid: string): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey(
    { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { kid, key: pair.privateKey, jwk: { ...jwk, kid } as JsonWebKey };
}

export async function accessToken(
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

export let team: Signer;
export let stranger: Signer;
export let portKey: { privateJwk: string; publicJwk: string; keyId: string };

export async function prepareConsole(): Promise<void> {
  team = await signer("team-key-1");
  stranger = await signer("team-key-1");
  portKey = await newKey();
}

/** GitHub の人（code ごと）: ログイン名と、入れるインストール先（users は、そのうち個人のアカウント） */
type GitHubPerson = {
  login: string;
  accounts: string[];
  users?: string[];
  /** 見られるリポジトリ（インストール先ごと）。書かなければ、ALL_REPOSITORIES のうちそのアカウントのもの全部 */
  sees?: Record<string, string[]>;
  /** 見られるリポジトリのうち、Admin の権限を持つもの。書かなければ、どれも持たない */
  manages?: string[];
  /** 見られるが、書き込めないリポジトリ */
  reads?: string[];
  /** 止めてあるインストール先 */
  suspended?: string[];
};
const ALL_REPOSITORIES = ["Acme/app", "Acme/secret", "Acme/Second", "other/tool"];
const PEOPLE: Record<string, GitHubPerson> = {
  // 組織 acme の、リポジトリ 1 つだけの外部の共同作業者
  "code-external": { login: "ext", accounts: ["Acme"], sees: { Acme: ["Acme/app"] } },
  // 管理する人（CONSOLE_ADMINS）でも、GitHub で見られるのは 1 つだけ
  "code-admin-external": { login: "boss", accounts: ["Acme"], sees: { Acme: ["Acme/app"] } },
  "code-owner": { login: "Acme", accounts: ["Acme"], users: ["Acme"] },
  "code-unlisted": { login: "unlisted", accounts: ["Acme"], sees: {} },
  "code-suspended": { login: "dev-s", accounts: ["Acme", "other"], suspended: ["other"] },
  "code-many": {
    login: "many",
    accounts: ["Acme"],
    sees: { Acme: [...Array.from({ length: 100 }, (_, i) => `Acme/r${i}`), "Acme/app"] },
  },
  // 個人のアカウント acme のコラボレーター（書き込めるのは app だけ）と、外された後（GitHub が、インストール先を返す・返さない）
  "code-helper": {
    login: "helper",
    accounts: ["Acme", "Helper"],
    users: ["Acme", "Helper"],
    manages: ["Acme/app"],
    reads: ["Acme/secret", "Acme/Second"],
  },
  "code-helper-reads": {
    login: "helper",
    accounts: ["Acme", "Helper"],
    users: ["Acme", "Helper"],
    reads: ["Acme/app", "Acme/secret", "Acme/Second"],
  },
  "code-helper-removed": { login: "helper", accounts: ["Helper"], users: ["Helper"] },
  // CONSOLE_ADMINS に無いが、GitHub で app の Admin の権限を持つ人と、それを外された後
  "code-lead": { login: "Lead", accounts: ["Acme"], manages: ["Acme/app"] },
  "code-lead-removed": { login: "Lead", accounts: ["Acme"] },
  "code-lead-other": { login: "Lead", accounts: ["other"] },
  // Factory の台のリポジトリ（FAKE_REPOSITORY）を見られる、書き込みの権限がある人と、無い人
  "code-writer": { login: "Boss", accounts: ["owner"], sees: { owner: ["owner/repo"] } },
  "code-viewer": { login: "someone", accounts: ["owner"], sees: { owner: ["owner/repo"] } },
  "code-none": { login: "boss", accounts: [] },
  "code-broken": { login: "broken", accounts: [] },
  "code-a": { login: "Dev-A", accounts: ["Acme"] },
  "code-b": { login: "dev-b", accounts: ["Acme"] },
  "code-admin": { login: "boss", accounts: ["Acme", "other"] },
  "code-admin-narrow": { login: "boss", accounts: ["Acme"] },
  "code-outsider": { login: "outsider", accounts: ["elsewhere"] },
  "code-outsider-acme": { login: "outsider", accounts: ["Acme"] },
};

/** App Manifest の code と、GitHub が返す App の値（作り物） */
export const APP_PEM =
  "-----BEGIN RSA PRIVATE KEY-----\ntest-not-a-real-key\n-----END RSA PRIVATE KEY-----";
export const created = (owner: string) => ({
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
export const exchanges: { client_id: string; client_secret: string }[] = [];

export const asked: string[] = [];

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

function repositoriesFor(person: GitHubPerson, id: number, url: URL): Response {
  const account = person.accounts[id] ?? "";
  // 止めてあるインストール先・見られるもののない人には、GitHub は中を答えない
  const all = person.sees === undefined ? ALL_REPOSITORIES : person.sees[account];
  if (all === undefined || person.suspended?.includes(account) === true) {
    return Response.json({}, { status: 403 });
  }
  const page = Number(url.searchParams.get("page"));
  const names = all.filter((name) => name.startsWith(`${account}/`));
  return Response.json({
    total_count: names.length,
    repositories: names.slice((page - 1) * 100, page * 100).map((name) => ({
      full_name: name,
      permissions: {
        admin: person.manages?.includes(name) === true,
        push: person.reads?.includes(name) !== true,
        pull: true,
      },
    })),
  });
}

/** トークンの持ち主として読む GitHub の API */
function asPerson(url: string, init: RequestInit | undefined): Response {
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const person = PEOPLE[auth.replace("Bearer gh-", "")];
  if (person === undefined) return Response.json({}, { status: 401 });
  if (url === "https://api.github.com/user") return Response.json({ login: person.login });
  const inside = /^https:\/\/api\.github\.com\/user\/installations\/(\d+)\/repositories\?/u.exec(
    url,
  );
  if (inside !== null) return repositoriesFor(person, Number(inside[1]), new URL(url));
  if (!url.startsWith("https://api.github.com/user/installations?")) {
    return Response.json({}, { status: 404 });
  }
  if (person.login === "broken") return Response.json({}, { status: 503 });
  const users = person.users ?? [];
  return Response.json({
    installations: person.accounts.map((a, id) => ({
      id,
      suspended_at: person.suspended?.includes(a) === true ? "2026-12-01T00:00:00Z" : null,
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

export const consoleEnv = (over: Partial<ConsoleEnv> = {}): ConsoleEnv => ({
  DB: env.DB,
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  CONSOLE_SESSION_KEY: "k".repeat(48),
  CONSOLE_ADMINS: "Boss",
  GITHUB_APP_CLIENT_ID: "Iv1.test",
  GITHUB_APP_CLIENT_SECRET: "test-client-secret",
  ...over,
});

export type Call = {
  method?: string;
  token?: string | null;
  cookie?: string;
  body?: unknown;
  headers?: Record<string, string>;
  env?: ConsoleEnv;
  now?: number;
  /** 管理画面の Worker から外への口。書かなければ、偽の GitHub と Access だけ */
  fetch?: typeof fetch;
};

/** ヘッダを書かない書き込みには、画面のスクリプトと同じヘッダを付ける */
function headersOf(c: Call, token: string | null): Headers {
  const write = c.method !== undefined && c.method !== "GET";
  const headers = new Headers(c.headers ?? (write ? { "x-factory-console": "1" } : {}));
  if (token !== null) headers.set("cf-access-jwt-assertion", token);
  if (c.cookie !== undefined) headers.set("cookie", c.cookie);
  return headers;
}

export async function call(path: string, c: Call = {}): Promise<Response> {
  const token = c.token === undefined ? await accessToken(team) : c.token;
  const headers = headersOf(c, token);
  const request = new Request(`${HOST}${path}`, {
    method: c.method ?? "GET",
    headers,
    ...(c.body === undefined ? {} : { body: JSON.stringify(c.body) }),
  });
  return handleConsole(request, c.env ?? consoleEnv(), {
    fetch: c.fetch ?? outside,
    now: () => c.now ?? NOW,
    screen,
  });
}

export const cookiePair = (response: Response, name: string): string => {
  const found = response.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return (found ?? "").split(";")[0] ?? "";
};

/** Access を通り、GitHub でログインした人の Cookie と Access の印 */
export async function signIn(
  code: string,
  sub = `access-${code}`,
  again: { account?: string; cookie?: string; now?: number; env?: ConsoleEnv } = {},
) {
  const now = again.now ?? NOW;
  const using = again.env ?? consoleEnv();
  const token = await accessToken(team, { sub, exp: now / 1000 + 600 });
  const query = again.account === undefined ? "" : `?account=${again.account}`;
  const start = await call(`/auth/login${query}`, { token, now, env: using });
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
  const cookies = [cookiePair(start, "__Host-factory-console-state"), again.cookie ?? ""];
  const done = await call(`/auth/callback?code=${code}&state=${state}`, {
    token,
    now,
    env: using,
    cookie: cookies.filter(Boolean).join("; "),
  });
  return {
    token,
    cookie: cookiePair(done, "__Host-factory-console"),
    status: done.status,
    location: done.headers.get("location"),
  };
}

export const PORTS = "/api/accounts/acme/ports";

export const port = (over: Record<string, unknown> = {}) => ({
  repository: "acme/app",
  kind: "",
  slot: 0,
  url: FIRE_URL,
  token: TOKEN,
  ...over,
});

export async function seed(): Promise<void> {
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
  await arrive(
    ["check", "github-actions"],
    ["pr-title", "github-actions"],
    ["pullfrog-approval", "pullfrog"],
    [QUEUE, "mergify"],
  );
}

/** 台帳にあるが、ログインした人に見えない（か、管理できない）リポジトリ */
export const HIDDEN = "Acme/secret";

export async function seedWithHidden(): Promise<void> {
  await seed();
  await env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'shadow', '{}', 0)",
  )
    .bind(HIDDEN)
    .run();
}

export async function cleanWithHidden(): Promise<void> {
  await cleanConsole();
  await env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(HIDDEN).run();
}

export const QUEUE = "Mergify Merge Queue";

/** PR に届いたチェック（名前と App）を、書いたものだけにする */
export async function arrive(...checks: (readonly [name: string, app: string])[]): Promise<void> {
  await clearPulls();
  const row = [REPOSITORY, 1] as const;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO pull_requests (repository, pr) VALUES (?, ?)").bind(...row),
    ...checks.map(([name, app]) =>
      env.DB.prepare(
        "INSERT INTO check_results (repository, pr, name, app_slug, completed_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(...row, name, app, NOW),
    ),
  ]);
}

export async function clearPulls(): Promise<void> {
  await env.DB.exec("DELETE FROM pull_requests");
  await env.DB.exec("DELETE FROM check_results");
  await env.DB.exec("DELETE FROM reviews");
}

export async function cleanConsole(): Promise<void> {
  vi.restoreAllMocks();
  forgetAccessKeys();
  asked.length = 0;
  exchanges.length = 0;
  await env.DB.exec("DELETE FROM console_views");
  await env.DB.exec("DELETE FROM github_apps");
  await env.DB.exec("DELETE FROM fire_ports");
  await env.DB.exec("DELETE FROM fire_port_keys");
  await env.DB.exec("DELETE FROM worker_status");
  await clearPulls();
  await env.DB.exec("DELETE FROM repository_mode_changes");
  await env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(REPOSITORY).run();
}
