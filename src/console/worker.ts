import { byCodeUnit } from "../flow/core/order.ts";
import { verifyAccess } from "./access.ts";
import { listRests, resumeRest } from "./account-rest-api.ts";
import { showActivity } from "./activity-api.ts";
import { APP_STATE_COOKIE, finishApp, listCreated, startApp } from "./app-api.ts";
import { clientOf, listApps } from "./app-store.ts";
import { removeAskRoutine, saveAskRoutine, showAskRoutine } from "./ask-routine-api.ts";
import { connectAxiom, disconnectAxiom, showAxiom, testAxiom } from "./axiom-api.ts";
import { showBoard } from "./board-api.ts";
import { changeClaudeKeys, removeClaudeKey, showClaudeKey } from "./claude-key-api.ts";
import { accessConfig } from "./core/access.ts";
import { readAppClients } from "./core/app-clients.ts";
import { accountName } from "./core/manifest.ts";
import { isAdmin } from "./core/ports-input.ts";
import { authorizeUrl, type LoginEnv, type Person, whoIs } from "./github-login.ts";
import { changeLabelInstructions, listLabelInstructions } from "./label-instructions-api.ts";
import { tryLabels } from "./label-trial-api.ts";
import { changeLabelSetting, listLabelWrites } from "./label-write-api.ts";
import { changeLimit, listLimits } from "./limits-api.ts";
import { localCi } from "./local-ci-api.ts";
import { changeReviewTarget, listReviewTargets } from "./merge-mode-api.ts";
import { changeMode, listModes } from "./modes-api.ts";
import { changeOwnLimit, listOwnLimits } from "./own-limits-api.ts";
import { changeOwnPortOrder, listOwnPortOrders } from "./own-port-order-api.ts";
import { changePairMode, showPairMode } from "./pair-mode-api.ts";
import { approvePolicy, revokePolicy } from "./policy-approvals-api.ts";
import { listPolicies } from "./policy-proposals-api.ts";
import { changePortOrder, listPortOrders } from "./port-order-api.ts";
import {
  type ApiAnswer,
  listPorts,
  type PortsEnv,
  refuse,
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
import { approveSplit } from "./split-approvals-api.ts";
import { listSplits } from "./splits-api.ts";
import { showStatus } from "./status-api.ts";
import { showStorage } from "./storage-api.ts";
import { showTimeline } from "./timeline-api.ts";
import { showTrace } from "./trace-api.ts";
import { changeTrunk, listTrunk } from "./trunk-api.ts";
import { collaboratingIn, hasView, removeView, saveView } from "./view.ts";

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
 * ログインしている人。Cookie は署名だけで確かめるので、ログアウトの前に写された Cookie も期限まで通ってしまう。
 * D1 の控えが消えていれば通さない
 */
async function sessionOf(
  request: Request,
  env: ConsoleEnv,
  signed: Checked,
  now: number,
): Promise<Session | null> {
  const who = await openSession(signed.key, cookieOf(request, SESSION_COOKIE), signed.sub, now);
  if (who === null) return null;
  return (await hasView(env, who.view)) ? who : null;
}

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

const clientId = (env: ConsoleEnv): string => (env.GITHUB_APP_CLIENT_ID ?? "").trim();

/** `using` は、ログインに使った App の値を持つ環境 */
type Login = { signed: Checked; who: Person; now: number; using: ConsoleEnv };

/**
 * GitHub の今の答えに無いのに、持ち越すアカウント。コラボレーターとして入っていたアカウントは、そのアカウントの App で
 * 聞き直しても無ければ、外されたと分かるので持ち越さない（別の App の答えには、もともと載らない）
 */
async function keptFrom(before: Session, env: ConsoleEnv, at: Login): Promise<string[]> {
  const missing = before.accounts.filter((name) => !at.who.repositories.has(name));
  const collaborating = new Set(await collaboratingIn(env, before.view));
  const kept: string[] = [];
  for (const name of missing) {
    const asked =
      collaborating.has(name) &&
      clientId(await loginEnv(env, at.signed.key, name)) === clientId(at.using);
    if (!asked) kept.push(name);
  }
  return kept;
}

/**
 * 同じ人が、別のアカウントの App でログインし直したら、入れるアカウントを足す。
 * 持ち越したアカウントは GitHub に確かめ直していないので、控えの期限は前の控えのままにする
 * （ログインし直し続けて、外されたアカウントに入り続けられないようにする）
 */
async function sessionFor(request: Request, env: ConsoleEnv, at: Login): Promise<Session> {
  const { signed, who, now } = at;
  const before = await sessionOf(request, env, signed, now);
  const same = before?.login.toLowerCase() === who.login.toLowerCase();
  const kept = same ? await keptFrom(before, env, at) : [];
  const carried = same && kept.length > 0 ? { from: before.view, accounts: kept } : null;
  const exp = expiryOf(now, carried === null ? undefined : before?.exp);
  const view = await saveView(env, {
    repositories: who.repositories,
    carried,
    replaced: before?.view ?? null,
    now,
    exp,
  });
  const accounts = [...kept, ...who.repositories.keys()].toSorted(byCodeUnit);
  return { login: who.login, accounts, view, sub: signed.sub, exp };
}

/** 控えを置いて、画面へ送る。置けなければ、ログインを成り立たせない */
async function openConsole(
  request: Request,
  env: ConsoleEnv,
  at: Login & { account: string | null },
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
  // 名指しでログインしたアカウントを、選んだ姿で開く。「GitHub から読み直す」とリポジトリの追加もここへ戻るので、
  // 足したものの出る一覧にする。入れなければ、その画面が App を入れる道を出す
  return redirect(at.account === null ? "/" : `/repositories?account=${at.account}`, [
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
  return openConsole(request, env, { signed, who, now: d.now(), using, account });
}

/** GitHub の作成の画面から戻る道。App の値を置いたら、入れる画面へ送る */
async function appCreated(
  request: Request,
  env: ConsoleEnv,
  signed: Checked,
  d: Deps,
): Promise<Response> {
  const who = await sessionOf(request, env, signed, d.now());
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
  list: (env: ConsoleEnv, at: At, now: number, query: URLSearchParams) => Promise<ApiAnswer>;
  write: (
    request: Request,
    env: ConsoleEnv,
    at: At,
    given: { body: unknown; now: number; fetch: typeof fetch },
  ) => Promise<ApiAnswer>;
  methods: readonly string[];
};

const readOnly = (list: Handlers["list"]): Handlers => ({
  list,
  write: () => Promise.resolve(refuse(405, "使えないメソッドです")),
  methods: [],
});

/** 一覧と、PUT で 1 つ選ぶだけの設定 */
const choosable = (
  list: (env: ConsoleEnv, who: Session, account: string) => Promise<ApiAnswer>,
  change: (
    ...at: [...Parameters<typeof list>, given: Parameters<Handlers["write"]>[3]]
  ) => Promise<ApiAnswer>,
): Handlers => ({
  list: (env, at) => list(env, at.who, at.account),
  write: (_request, env, at, given) => change(env, at.who, at.account, given),
  methods: ["PUT"],
});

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
  status: readOnly((env, at, now) => showStatus(env, at.who, at.account, now)),
  storage: readOnly((env, _at, now) => showStorage(env, now)),
  board: readOnly((env, at, now, query) => showBoard(env, at, { query, now })),
  activity: readOnly((env, at, now, query) => showActivity(env, at, { query, now })),
  timeline: readOnly((env, at, _now, query) => showTimeline(env, at, query)),
  trace: readOnly((env, at, now, query) => showTrace(env, at, { query, now })),
  claude: {
    list: (env, at) => showClaudeKey(env, at.who, at.account),
    write: (request, env, at, given) =>
      request.method === "PUT"
        ? changeClaudeKeys(env, at.who, at.account, given)
        : removeClaudeKey(env, at.who, at.account, given.body),
    methods: ["PUT", "DELETE"],
  },
  "ask-routine": {
    list: (env, at, now) => showAskRoutine(env, at.who, at.account, now),
    write: (request, env, at, given) =>
      request.method === "PUT"
        ? saveAskRoutine(env, at.who, at.account, given)
        : removeAskRoutine(env, at.who, at.account),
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
  limits: choosable(listLimits, changeLimit),
  "own-limits": choosable(listOwnLimits, changeOwnLimit),
  "port-order": choosable(listPortOrders, changePortOrder),
  "own-port-order": choosable(listOwnPortOrders, changeOwnPortOrder),
  merge: choosable(listReviewTargets, changeReviewTarget),
  "local-ci": choosable(localCi.list, localCi.change),
  policies: {
    list: (env, at, now) => listPolicies(env, at.who, at.account, now),
    write: (request, env, at, given) => {
      const change = request.method === "DELETE" ? revokePolicy : approvePolicy;
      return change(env, at.who, at.account, given);
    },
    methods: ["POST", "DELETE"],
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
  rests: {
    list: (env, at, now) => listRests(env, at.who, at.account, now),
    write: (_request, env, at, given) => resumeRest(env, at.who, at.account, given),
    methods: ["POST"],
  },
  splits: {
    list: (env, at, now) => listSplits(env, at.who, at.account, now),
    write: (_request, env, at, given) => approveSplit(env, at.who, at.account, given),
    methods: ["POST"],
  },
  labels: {
    list: (env, at) => listLabelWrites(env, at.who, at.account),
    write: (_request, env, at, given) => changeLabelSetting(env, at.who, at.account, given),
    methods: ["PUT"],
  },
};

function refuseWrite(request: Request, methods: Handlers["methods"]): ApiAnswer | null {
  if (!methods.includes(request.method)) return refuse(405, "使えないメソッドです");
  if (!sameSite(request)) return { status: 403, body: { error: "画面から呼んでください" } };
  return null;
}

/**
 * コラボレーターに任せる書き込み。道を足したときに黙って広がらないよう、許すものを並べる。splits は、本体の Worker が
 * 書き込みの権限を GitHub に聞く（`/split` のコメントで認められる人と同じにする）
 */
const COLLABORATOR_WRITES = new Set(["ports", "own-limits", "own-port-order", "splits"]);

async function refuseCollaborator(env: ConsoleEnv, at: At, name: string) {
  if (COLLABORATOR_WRITES.has(name) || isAdmin(env.CONSOLE_ADMINS, at.who.login)) return null;
  if (!(await collaboratingIn(env, at.who.view)).includes(at.account)) return null;
  const error =
    "個人のアカウントのコラボレーターが変えられるのは、自分の起動用 API とその使い方と、自分の「同時に進める Issue の数」と、分割の案を認めることだけです";
  return { status: 403, body: { error } };
}

async function resource(
  request: Request,
  env: ConsoleEnv,
  to: { at: At; name: string; handlers: Handlers },
  d: Deps,
): Promise<ApiAnswer> {
  const { at, name, handlers } = to;
  if (!at.who.accounts.includes(at.account)) return refuse(403, "入れないアカウントです");
  if (request.method === "GET") {
    return handlers.list(env, at, d.now(), new URL(request.url).searchParams);
  }
  const refused =
    refuseWrite(request, handlers.methods) ?? (await refuseCollaborator(env, at, name));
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
    const listed = await listCreated(env, who, await loginAccounts(env));
    return json(listed.status, listed.body);
  }
  if (request.method !== "PUT") return json(405, { error: "使えないメソッドです" });
  if (!sameSite(request)) return json(403, { error: "画面から呼んでください" });
  const consoleUrl = new URL(request.url).origin;
  const started = await startApp(env, who, { body: await readBody(request), consoleUrl });
  const headers = started.cookie === undefined ? undefined : { "set-cookie": started.cookie };
  return json(started.status, started.body, headers);
}

/** 控えを消せなければ、写された Cookie が使えるままなので、ログアウトしたことにしない */
async function logOut(request: Request, env: ConsoleEnv, who: Session): Promise<Response> {
  if (request.method !== "DELETE") return json(405, { error: "使えないメソッドです" });
  if (!sameSite(request)) return json(403, { error: "画面から呼んでください" });
  try {
    await removeView(env, who.view);
  } catch (error) {
    console.error("ログインの控えを消せませんでした", error);
    return json(503, { error: "ログアウトできませんでした。もう一度押してください" });
  }
  return json(200, { signed_out: true }, { "set-cookie": setCookie(SESSION_COOKIE, "", 0) });
}

async function me(request: Request, env: ConsoleEnv, who: Session): Promise<Response> {
  if (request.method !== "GET") return json(404, { error: "道がありません" });
  const named = await loginAccounts(env);
  return json(200, {
    login: who.login,
    accounts: who.accounts,
    others: named.filter((account) => !who.accounts.includes(account)),
  });
}

/** 全リポジトリに共通の設定なので、アカウントを選ばない。RESOURCES の門（resource）を通らないので、ここで確かめる */
async function pairMode(
  request: Request,
  env: ConsoleEnv,
  who: Session,
  d: Deps,
): Promise<Response> {
  const answer = await (request.method === "GET"
    ? showPairMode(env, who)
    : (refuseWrite(request, ["PUT"]) ??
      changePairMode(env, who, { body: await readBody(request), now: d.now() })));
  return json(answer.status, answer.body);
}

/** アカウントを選ばない道 */
const OWN: Record<
  string,
  (request: Request, env: ConsoleEnv, who: Session, d: Deps) => Promise<Response>
> = { "/api/me": me, "/api/apps": apps, "/api/session": logOut, "/api/pair-mode": pairMode };

async function api(request: Request, env: ConsoleEnv, who: Session, d: Deps): Promise<Response> {
  const { pathname } = new URL(request.url);
  const own = Object.hasOwn(OWN, pathname) ? OWN[pathname] : undefined;
  if (own !== undefined) return own(request, env, who, d);
  const m = /^\/api\/accounts\/([a-z0-9-]+)\/([a-z-]+)$/u.exec(pathname);
  const name = m?.[2] ?? "";
  // constructor など、Object.prototype の名前を受け手として引かない
  const handlers = Object.hasOwn(RESOURCES, name) ? RESOURCES[name] : undefined;
  if (m === null || handlers === undefined) return json(404, { error: "道がありません" });
  const at = { who, account: m[1] ?? "" };
  const answer = await resource(request, env, { at, name, handlers }, d);
  return json(answer.status, answer.body);
}

const INSTALLED = /^\/app\/installed\/([a-z0-9-]+)$/u;

/**
 * GitHub で App を入れた・リポジトリを足した後に戻る道（App の Setup URL）。付いてくる installation_id は、だれでも書けるので
 * 読まない。見られるリポジトリは、認可をもう一度通って、本人のトークンで読む
 */
const installedAt = (pathname: string): Response | null => {
  const account = accountName(INSTALLED.exec(pathname)?.[1]);
  return account === null ? null : redirect(`/auth/login?account=${account}`, []);
};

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
  if (found !== undefined) return found(request, env, signed, d);
  return Promise.resolve(installedAt(pathname) ?? d.screen(request));
}

async function route(
  request: Request,
  env: ConsoleEnv,
  signed: Checked,
  d: Deps,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/api/")) return page(request, env, signed, d);
  const who = await sessionOf(request, env, signed, d.now());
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
