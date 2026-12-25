import { verifyAccess } from "./access.ts";
import { accessConfig } from "./core/access.ts";
import { authorizeUrl, type LoginEnv, whoIs } from "./github-login.ts";
import { changeMode, listModes } from "./modes-api.ts";
import { consolePage } from "./page.ts";
import { type ApiAnswer, listPorts, type PortsEnv, registerPort, removePort } from "./ports-api.ts";
import {
  cookieOf,
  openSession,
  sealSession,
  type Session,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
  setCookie,
} from "./session.ts";

/**
 * 管理画面の Worker の入り口（係の Worker とは別に配る。docs/design/console.md）。
 * どの道も、まず Cloudflare Access の印を確かめる。その後、GitHub でログインした人だけが API を呼べる
 */
export type ConsoleEnv = PortsEnv &
  LoginEnv & {
    ACCESS_TEAM_DOMAIN?: string;
    ACCESS_AUD?: string;
    CONSOLE_SESSION_KEY?: string;
  };

type Deps = { fetch: typeof fetch; now: () => number };

const STATE_COOKIE = "__Host-factory-console-state";
const STATE_MAX_AGE_SECONDS = 600;
/** 短い鍵で署名した控えは、総当たりで作れる */
const MIN_SESSION_KEY = 32;

const json = (status: number, body: unknown, headers: HeadersInit = {}): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

const redirect = (location: string, cookies: string[]): Response => {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
};

const callbackUrl = (request: Request): string => new URL("/auth/callback", request.url).href;

function startLogin(request: Request, env: ConsoleEnv): Response {
  const state = crypto.getRandomValues(new Uint8Array(24)).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
  const to = authorizeUrl(env, state, callbackUrl(request));
  if (to === null) return json(503, { error: "GitHub App のクライアント ID を置いていません" });
  return redirect(to, [setCookie(STATE_COOKIE, state, STATE_MAX_AGE_SECONDS)]);
}

async function finishLogin(
  request: Request,
  env: ConsoleEnv,
  signed: { key: string; sub: string },
  d: Deps,
): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  // 始めたブラウザと同じか（ほかの人の code を、自分のログインとして踏ませない）
  if (state === "" || code === "" || state !== cookieOf(request, STATE_COOKIE)) {
    return json(400, { error: "ログインをやり直してください" });
  }
  const who = await whoIs(env, code, callbackUrl(request), d.fetch);
  if (who === null) return json(502, { error: "GitHub でのログインを確かめられませんでした" });
  const session = await sealSession(signed.key, { ...who, sub: signed.sub }, d.now());
  return redirect("/", [
    setCookie(SESSION_COOKIE, session, SESSION_MAX_AGE_SECONDS),
    setCookie(STATE_COOKIE, "", 0),
  ]);
}

/**
 * 書き換える要求は、画面のスクリプトが付けるヘッダと、同じ送り元（Origin）を求める。
 * ほかのサイトのフォームは、このヘッダを付けられない
 */
function sameSite(request: Request): boolean {
  if (request.headers.get("x-factory-console") !== "1") return false;
  const origin = request.headers.get("origin");
  return origin === null || origin === new URL(request.url).origin;
}

async function readBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

type At = { who: Session; account: string };
type Handlers = {
  list: (env: ConsoleEnv, at: At, now: number) => Promise<ApiAnswer>;
  write: (
    request: Request,
    env: ConsoleEnv,
    at: At,
    given: { body: unknown; now: number },
  ) => Promise<ApiAnswer>;
  methods: readonly string[];
};

/** `/api/accounts/<アカウント>/<名前>` の名前ごとの受け手 */
const RESOURCES: Record<string, Handlers> = {
  ports: {
    list: (env, at, now) => listPorts(env, at.who, at.account, now),
    write: (request, env, at, given) =>
      request.method === "PUT"
        ? registerPort(env, at.who, at.account, given)
        : removePort(env, at.who, at.account, given.body),
    methods: ["PUT", "DELETE"],
  },
  repositories: {
    list: (env, at, now) => listModes(env, at.who, at.account, now),
    write: (_request, env, at, given) => changeMode(env, at.who, at.account, given),
    methods: ["PUT"],
  },
};

async function resource(
  request: Request,
  env: ConsoleEnv,
  to: { at: At; handlers: Handlers },
  d: Deps,
): Promise<ApiAnswer> {
  const { at, handlers } = to;
  if (!at.who.accounts.includes(at.account)) {
    return { status: 403, body: { error: "入れないアカウントです" } };
  }
  if (request.method === "GET") return handlers.list(env, at, d.now());
  const refused = handlers.methods.includes(request.method)
    ? sameSite(request)
      ? null
      : { status: 403, body: { error: "画面から呼んでください" } }
    : { status: 405, body: { error: "使えないメソッドです" } };
  if (refused !== null) return refused;
  return handlers.write(request, env, at, { body: await readBody(request), now: d.now() });
}

async function api(request: Request, env: ConsoleEnv, who: Session, d: Deps): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/me" && request.method === "GET") {
    return json(200, { login: who.login, accounts: who.accounts });
  }
  const m = /^\/api\/accounts\/([a-z0-9-]+)\/([a-z]+)$/u.exec(pathname);
  const name = m?.[2] ?? "";
  // constructor など、Object.prototype の名前を受け手として引かない
  const handlers = Object.hasOwn(RESOURCES, name) ? RESOURCES[name] : undefined;
  if (m === null || handlers === undefined) return json(404, { error: "道がありません" });
  const answer = await resource(request, env, { at: { who, account: m[1] ?? "" }, handlers }, d);
  return json(answer.status, answer.body);
}

type Checked = { key: string; sub: string };

/** API の外の道（画面と、ログインの行きと帰り） */
function page(request: Request, env: ConsoleEnv, signed: Checked, d: Deps): Promise<Response> {
  const { pathname } = new URL(request.url);
  const to = request.method === "GET" ? pathname : "";
  if (to === "/") return Promise.resolve(consolePage());
  if (to === "/auth/login") return Promise.resolve(startLogin(request, env));
  if (to === "/auth/callback") return finishLogin(request, env, signed, d);
  return Promise.resolve(json(404, { error: "道がありません" }));
}

async function route(
  request: Request,
  env: ConsoleEnv,
  signed: Checked,
  d: Deps,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/api/")) return page(request, env, signed, d);
  const cookie = cookieOf(request, SESSION_COOKIE);
  const who = await openSession(signed.key, cookie, signed.sub, d.now());
  if (who === null)
    return json(401, { error: "GitHub でログインしてください", login: "/auth/login" });
  return api(request, env, who, d);
}

export async function handleConsole(
  request: Request,
  env: ConsoleEnv,
  deps: Partial<Deps> = {},
): Promise<Response> {
  const d: Deps = { fetch: fetch, now: Date.now, ...deps };
  const config = accessConfig(env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
  const key = (env.CONSOLE_SESSION_KEY ?? "").trim();
  // 設定が足りないときは、開けずに閉じる
  if (config === null || key.length < MIN_SESSION_KEY) {
    return json(503, { error: "管理画面の設定が足りません" });
  }
  const access = await verifyAccess(request, config, d.fetch, d.now());
  if (access === null) return json(401, { error: "Cloudflare Access を通ってください" });
  return route(request, env, { key, sub: access.sub }, d);
}

export default {
  fetch: (request: Request, env: ConsoleEnv): Promise<Response> => handleConsole(request, env),
} satisfies ExportedHandler<ConsoleEnv>;
