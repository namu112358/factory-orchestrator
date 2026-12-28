import { byCodeUnit } from "../flow/core/order.ts";
import { verifyAccess } from "./access.ts";
import { APP_STATE_COOKIE, finishApp, listCreated, startApp } from "./app-api.ts";
import { clientOf, listApps } from "./app-store.ts";
import { connectAxiom, disconnectAxiom, showAxiom, testAxiom } from "./axiom-api.ts";
import { changeClaudeKeys, removeClaudeKey, showClaudeKey } from "./claude-key-api.ts";
import { accessConfig } from "./core/access.ts";
import { readAppClients } from "./core/app-clients.ts";
import { accountName } from "./core/manifest.ts";
import { authorizeUrl, type LoginEnv, type Person, whoIs } from "./github-login.ts";
import { changeLabelInstructions, listLabelInstructions } from "./label-instructions-api.ts";
import { tryLabels } from "./label-trial-api.ts";
import { changeLabelSetting, listLabelWrites } from "./label-write-api.ts";
import { changeLimit, listLimits } from "./limits-api.ts";
import { changeMergeMode, listMergeModes } from "./merge-mode-api.ts";
import { changeMode, listModes } from "./modes-api.ts";
import { changeOwnLimit, listOwnLimits } from "./own-limits-api.ts";
import {
  type ApiAnswer,
  listPorts,
  type PortsEnv,
  registerPort,
  removePort,
  renamePort,
} from "./ports-api.ts";
import {
  cookieOf,
  expiryOf,
  openSession,
  sealSession,
  type Session,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
  setCookie,
} from "./session.ts";
import { connectSlack, disconnectSlack, showSlack } from "./slack-api.ts";
import {
  changeSlackChannel,
  changeSlackUser,
  listSlackChannels,
  listSlackUsers,
  testSlack,
} from "./slack-targets-api.ts";
import { showStatus } from "./status-api.ts";
import { changeTrunk, listTrunk } from "./trunk-api.ts";
import { saveView } from "./view.ts";

/**
 * 管理画面の Worker の、門と API（入り口は console/src/server.ts。docs/design/console.md）。
 * どの道も、まず Cloudflare Access の印を確かめる。その後、GitHub でログインした人だけが API を呼べる
 */
export type ConsoleEnv = PortsEnv &
  LoginEnv & {
    ACCESS_TEAM_DOMAIN?: string;
    ACCESS_AUD?: string;
    CONSOLE_SESSION_KEY?: string;
    /** ほかのアカウントの App のログインの値（core/app-clients.ts） */
    GITHUB_APP_CLIENTS?: string;
  };

type Deps = {
  fetch: typeof fetch;
  now: () => number;
  /** API とログインの道のほか（画面とそのファイル）。Access の印を確かめた後にだけ呼ぶ */
  screen: (request: Request) => Promise<Response>;
};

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

type Checked = { key: string; sub: string };

/**
 * ログインに使う App。アカウントを名指ししたら、そのアカウントの App（管理画面から作ったもの・環境の値に置いたもの）で確かめる。
 * 非公開の App は持ち主のアカウントにしか入らないので、アカウントごとに、その App でログインする
 */
async function loginEnv(env: ConsoleEnv, key: string, account: string | null): Promise<ConsoleEnv> {
  if (account === null) return env;
  const client =
    (await clientOf(env, account, key)) ??
    readAppClients(env.GITHUB_APP_CLIENTS).clients.get(account);
  return { ...env, ...client };
}

/** 名指しでログインできるアカウント（App の値を置いてあるもの） */
async function loginAccounts(env: ConsoleEnv): Promise<string[]> {
  const created = (await listApps(env)).map((app) => app.account);
  const placed = readAppClients(env.GITHUB_APP_CLIENTS).clients.keys();
  return [...new Set([...created, ...placed])].toSorted(byCodeUnit);
}

/**
 * 既定の App が非公開だと、ほかのアカウントの人は GitHub の画面で行き止まりになる。
 * 認可を始める前に選べるように、行き先は画面にし、選べるアカウントの名前を添える
 */
const signInFirst = async (env: ConsoleEnv): Promise<Response> =>
  json(401, {
    error: "GitHub でログインしてください",
    login: "/",
    accounts: await loginAccounts(env),
  });

async function startLogin(request: Request, env: ConsoleEnv, signed: Checked): Promise<Response> {
  const account = accountName(new URL(request.url).searchParams.get("account"));
  const nonce = crypto.getRandomValues(new Uint8Array(24)).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
  // 戻ったときに、どのアカウントの App で確かめるかを、始めたブラウザの控えから読む
  const state = account === null ? nonce : `${nonce}.${account}`;
  const to = authorizeUrl(await loginEnv(env, signed.key, account), state, callbackUrl(request));
  if (to === null) return json(503, { error: "GitHub App のクライアント ID を置いていません" });
  return redirect(to, [setCookie(STATE_COOKIE, state, STATE_MAX_AGE_SECONDS)]);
}

/**
 * 同じ人が、別のアカウントの App でログインし直したら、入れるアカウントを足す。
 * 持ち越したアカウントは GitHub に確かめ直していないので、控えの期限は前の控えのままにする
 * （ログインし直し続けて、外されたアカウントに入り続けられないようにする）
 */
async function sessionFor(
  request: Request,
  env: ConsoleEnv,
  at: { signed: Checked; who: Person; now: number },
): Promise<Session> {
  const { signed, who, now } = at;
  const before = await openSession(signed.key, cookieOf(request, SESSION_COOKIE), signed.sub, now);
  const same = before?.login.toLowerCase() === who.login.toLowerCase();
  const kept = same ? before.accounts.filter((name) => !who.repositories.has(name)) : [];
  const carried = same && kept.length > 0 ? { from: before.view, accounts: kept } : null;
  const exp = expiryOf(now, carried === null ? undefined : before?.exp);
  const view = await saveView(env, { repositories: who.repositories, carried, now, exp });
  const accounts = [...kept, ...who.repositories.keys()].toSorted(byCodeUnit);
  return { login: who.login, accounts, view, sub: signed.sub, exp };
}

/** 控えを置いて、画面へ送る。置けなければ、ログインを成り立たせない */
async function openConsole(
  request: Request,
  env: ConsoleEnv,
  at: { signed: Checked; who: Person; now: number; account: string | null },
): Promise<Response> {
  const session = await sessionFor(request, env, at).catch((error: unknown) => {
    console.error("見られるリポジトリの控えを置けませんでした", error);
    return null;
  });
  if (session === null) {
    return json(503, {
      error: "ログインの控えを置けませんでした。マイグレーションを確かめてください",
    });
  }
  // 名指しでログインしたアカウントを、選んだ姿で開く
  const chosen = session.accounts.find((name) => name === at.account);
  return redirect(chosen === undefined ? "/" : `/?account=${chosen}`, [
    setCookie(SESSION_COOKIE, await sealSession(at.signed.key, session), SESSION_MAX_AGE_SECONDS),
    setCookie(STATE_COOKIE, "", 0),
  ]);
}

async function finishLogin(
  request: Request,
  env: ConsoleEnv,
  signed: Checked,
  d: Deps,
): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  // 始めたブラウザと同じか（ほかの人の code を、自分のログインとして踏ませない）
  if (state === "" || code === "" || state !== cookieOf(request, STATE_COOKIE)) {
    return json(400, { error: "ログインをやり直してください" });
  }
  const account = accountName(state.split(".")[1]);
  const using = await loginEnv(env, signed.key, account);
  const who = await whoIs(using, code, callbackUrl(request), d.fetch);
  if (who === null) return json(502, { error: "GitHub でのログインを確かめられませんでした" });
  return openConsole(request, env, { signed, who, now: d.now(), account });
}

/** GitHub の作成の画面から戻る道。App の値を置いたら、入れる画面へ送る */
async function appCreated(
  request: Request,
  env: ConsoleEnv,
  signed: Checked,
  d: Deps,
): Promise<Response> {
  const who = await openSession(signed.key, cookieOf(request, SESSION_COOKIE), signed.sub, d.now());
  if (who === null) return signInFirst(env);
  const done = await finishApp(request, env, {
    who,
    sessionKey: signed.key,
    fetch: d.fetch,
    now: d.now(),
  });
  const clear = setCookie(APP_STATE_COOKIE, "", 0);
  if ("install" in done) return redirect(done.install, [clear]);
  return json(done.status, { error: done.error }, { "set-cookie": clear });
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
    given: { body: unknown; now: number; fetch: typeof fetch },
  ) => Promise<ApiAnswer>;
  methods: readonly string[];
};

/** `/api/accounts/<アカウント>/<名前>` の名前ごとの受け手 */
const RESOURCES: Record<string, Handlers> = {
  ports: {
    list: (env, at, now) => listPorts(env, at.who, at.account, now),
    write: (request, env, at, given) => {
      if (request.method === "PUT") return registerPort(env, at.who, at.account, given);
      const change = request.method === "PATCH" ? renamePort : removePort;
      return change(env, at.who, at.account, given.body);
    },
    methods: ["PUT", "PATCH", "DELETE"],
  },
  repositories: {
    list: (env, at, now) => listModes(env, at.who, at.account, now),
    write: (_request, env, at, given) => changeMode(env, at.who, at.account, given),
    methods: ["PUT"],
  },
  status: {
    list: (env, at, now) => showStatus(env, at.who, at.account, now),
    write: () => Promise.resolve({ status: 405, body: { error: "使えないメソッドです" } }),
    methods: [],
  },
  claude: {
    list: (env, at) => showClaudeKey(env, at.who, at.account),
    write: (request, env, at, given) =>
      request.method === "PUT"
        ? changeClaudeKeys(env, at.who, at.account, given)
        : removeClaudeKey(env, at.who, at.account, given.body),
    methods: ["PUT", "DELETE"],
  },
  slack: {
    list: (env, at) => showSlack(env, at.who, at.account),
    write: (request, env, at, given) =>
      request.method === "PUT"
        ? connectSlack(env, at.who, at.account, given)
        : disconnectSlack(env, at.who, at.account),
    methods: ["PUT", "DELETE"],
  },
  axiom: {
    list: (env, at) => showAxiom(env, at.who, at.account),
    write: (request, env, at, given) => {
      if (request.method === "DELETE") return disconnectAxiom(env, at.who, at.account);
      const write = request.method === "PUT" ? connectAxiom : testAxiom;
      return write(env, at.who, at.account, given);
    },
    methods: ["PUT", "POST", "DELETE"],
  },
  "slack-users": {
    list: (env, at) => listSlackUsers(env, at.who, at.account),
    write: (_request, env, at, given) => changeSlackUser(env, at.who, at.account, given),
    methods: ["PUT"],
  },
  "slack-channels": {
    list: (env, at) => listSlackChannels(env, at.who, at.account),
    write: (_request, env, at, given) => changeSlackChannel(env, at.who, at.account, given),
    methods: ["PUT"],
  },
  "slack-tests": {
    list: () => Promise.resolve({ status: 405, body: { error: "使えないメソッドです" } }),
    write: (_request, env, at, given) => testSlack(env, at.who, at.account, given),
    methods: ["POST"],
  },
  limits: {
    list: (env, at) => listLimits(env, at.who, at.account),
    write: (_request, env, at, given) => changeLimit(env, at.who, at.account, given),
    methods: ["PUT"],
  },
  "own-limits": {
    list: (env, at) => listOwnLimits(env, at.who, at.account),
    write: (_request, env, at, given) => changeOwnLimit(env, at.who, at.account, given),
    methods: ["PUT"],
  },
  merge: {
    list: (env, at) => listMergeModes(env, at.who, at.account),
    write: (_request, env, at, given) => changeMergeMode(env, at.who, at.account, given),
    methods: ["PUT"],
  },
  trunk: {
    list: (env, at) => listTrunk(env, at.who, at.account),
    write: (_request, env, at, given) => changeTrunk(env, at.who, at.account, given),
    methods: ["PUT"],
  },
  instructions: {
    list: (env, at) => listLabelInstructions(env, at.who, at.account),
    write: (_request, env, at, given) => changeLabelInstructions(env, at.who, at.account, given),
    methods: ["PUT"],
  },
  trials: {
    list: () => Promise.resolve({ status: 405, body: { error: "使えないメソッドです" } }),
    write: (_request, env, at, given) => tryLabels(env, at.who, at.account, given),
    methods: ["POST"],
  },
  labels: {
    list: (env, at) => listLabelWrites(env, at.who, at.account),
    write: (_request, env, at, given) => changeLabelSetting(env, at.who, at.account, given),
    methods: ["PUT"],
  },
};

function refuseWrite(request: Request, methods: Handlers["methods"]): ApiAnswer | null {
  if (!methods.includes(request.method)) {
    return { status: 405, body: { error: "使えないメソッドです" } };
  }
  if (!sameSite(request)) return { status: 403, body: { error: "画面から呼んでください" } };
  return null;
}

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
  const refused = refuseWrite(request, handlers.methods);
  if (refused !== null) return refused;
  return handlers.write(request, env, at, {
    body: await readBody(request),
    now: d.now(),
    fetch: d.fetch,
  });
}

/** 作った App の一覧と、作成の画面へ送る中身（アカウントは、まだ入れないので、道に入れずに中身で受ける） */
async function apps(request: Request, env: ConsoleEnv, who: Session): Promise<Response> {
  if (request.method === "GET") {
    const listed = await listCreated(env, who);
    return json(listed.status, listed.body);
  }
  if (request.method !== "PUT") return json(405, { error: "使えないメソッドです" });
  if (!sameSite(request)) return json(403, { error: "画面から呼んでください" });
  const consoleUrl = new URL(request.url).origin;
  const started = await startApp(env, who, { body: await readBody(request), consoleUrl });
  const headers = started.cookie === undefined ? undefined : { "set-cookie": started.cookie };
  return json(started.status, started.body, headers);
}

async function api(request: Request, env: ConsoleEnv, who: Session, d: Deps): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/me" && request.method === "GET") {
    const named = await loginAccounts(env);
    return json(200, {
      login: who.login,
      accounts: who.accounts,
      others: named.filter((account) => !who.accounts.includes(account)),
    });
  }
  if (pathname === "/api/apps") return apps(request, env, who);
  const m = /^\/api\/accounts\/([a-z0-9-]+)\/([a-z-]+)$/u.exec(pathname);
  const name = m?.[2] ?? "";
  // constructor など、Object.prototype の名前を受け手として引かない
  const handlers = Object.hasOwn(RESOURCES, name) ? RESOURCES[name] : undefined;
  if (m === null || handlers === undefined) return json(404, { error: "道がありません" });
  const answer = await resource(request, env, { at: { who, account: m[1] ?? "" }, handlers }, d);
  return json(answer.status, answer.body);
}

type Page = (request: Request, env: ConsoleEnv, signed: Checked, d: Deps) => Promise<Response>;

/** ログイン・App の作成の、行きと帰り */
const PAGES: Record<string, Page> = {
  "/auth/login": startLogin,
  "/auth/callback": finishLogin,
  "/app/created": appCreated,
};

function page(request: Request, env: ConsoleEnv, signed: Checked, d: Deps): Promise<Response> {
  if (request.method !== "GET") return Promise.resolve(json(404, { error: "道がありません" }));
  const { pathname } = new URL(request.url);
  const found = Object.hasOwn(PAGES, pathname) ? PAGES[pathname] : undefined;
  return found === undefined ? d.screen(request) : found(request, env, signed, d);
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
  if (who === null) return signInFirst(env);
  return api(request, env, who, d);
}

export async function handleConsole(
  request: Request,
  env: ConsoleEnv,
  deps: Pick<Deps, "screen"> & Partial<Deps>,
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
