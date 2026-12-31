/**
 * GitHub を読む・書くトークンを決める。GitHub App（GITHUB_APP_ID・GITHUB_APP_PRIVATE_KEY）があれば、見るリポジトリの
 * インストールのトークンを、使い道ごとの権限に絞って作る。無ければ個人のトークン（GITHUB_READ_TOKEN・GITHUB_WRITE_TOKEN）を使う。
 * 非公開のリポジトリのチェックの結果は、fine-grained の個人のトークンでは読めず、App の Checks の read が要る
 * （docs/runbooks/setup.md）。
 * AI の PR を作る App のトークン（src/dispatch/open-pull.ts）も、同じ作り方（mintAppToken）で作る。
 */
import { RequestError } from "@octokit/request-error";
import { SignJWT } from "jose";

import { type GithubClient, githubClient } from "./client.ts";
import {
  accessTokenOf,
  accessTokenRequest,
  appOwnerOf,
  appSlugOf,
  type AccessTokenRequest,
  INSTALLATION_PAGES,
  installationIdOf,
  installationPermissionsOf,
  INSTALLATIONS_PER_PAGE,
  isRepositoryName,
  jwtTimes,
  pkcs8Of,
  readTokenRequest,
} from "./core/app-token.ts";
import type { TokenSource } from "./core/rate-limit.ts";

export type ReadTokenEnv = {
  GITHUB_READ_TOKEN?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_REPOSITORY?: string;
  GITHUB_API_URL?: string;
};

const DEFAULT_GITHUB_API = "https://api.github.com";
const TIMEOUT_MS = 10_000;
/** 切れる少し前に作り直す（読んでいる途中で切れないように） */
const REFRESH_BEFORE_MS = 5 * 60_000;
/** 受け口が Webhook の答えの前に呼ぶ（GitHub は 10 秒で切る）ので、それより前に諦める */
const OWNER_TIMEOUT_MS = 5000;
/** 作れなかった後、もう一度試すまでの間（見直しのたびに GitHub を呼ばない。外への呼び出しの上限のため） */
const RETRY_AFTER_MS = 60_000;

/** refused: App にその権限が無く、断られて作れなかった */
type Cached = { token: string | null; until: number; refused?: boolean };

/** isolate ごとの控え。鍵は App・リポジトリ・API の URL・使い道（トークンは 1 時間で切れる） */
const cache = new Map<string, Cached>();

type AppSelf = { owner: string; slug: string | null };

/** isolate ごとの控え。鍵は App・API の URL */
const selves = new Map<string, AppSelf>();

/** 試験が控えを空にする */
export const forgetReadTokens = (): void => {
  cache.clear();
  selves.clear();
};

async function signJwt(appId: string, pem: string, now: number): Promise<string | null> {
  const der = pkcs8Of(pem);
  if (der === null) return null;
  try {
    const key = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const { iat, exp } = jwtTimes(now);
    return await new SignJWT()
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuer(appId)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(key);
  } catch {
    return null;
  }
}

/** App の JWT かインストールのトークンで GitHub を呼ぶ Octokit */
export const appClient = (
  target: { api: string },
  fetcher: typeof fetch,
  token: string,
  timeoutMs: number = TIMEOUT_MS,
): GithubClient =>
  githubClient({ token, fetcher, userAgent: "routines-metrics", baseUrl: target.api, timeoutMs });

/**
 * 1 回呼んだ答え。2xx でなければ json は undefined で、断られた答えの本文は refused に入れる（そのままログに出さず、要る欄だけを読む）。
 * 届かなければ status は 0
 */
export async function answerOf(
  call: () => Promise<{ status: number; data: unknown }>,
): Promise<{ status: number; json: unknown; refused?: unknown }> {
  try {
    const { status, data } = await call();
    return { status, json: data };
  } catch (error) {
    const response = error instanceof RequestError ? error.response : undefined;
    return { status: response?.status ?? 0, json: undefined, refused: response?.data };
  }
}

type AppKey = { appId: string; pem: string; api: string };

type App = AppKey & { repository: string };

type AppValues = {
  idName: string;
  keyName: string;
  appId: string | undefined;
  pem: string | undefined;
  repository: string | undefined;
  api: string | undefined;
};

/** App の値が無い・片方だけのときは null（片方だけなら、名前を出してログに残す） */
function appKeyFrom(values: Omit<AppValues, "repository">): AppKey | null {
  const appId = values.appId?.trim() ?? "";
  const pem = values.pem ?? "";
  if (appId === "" && pem === "") return null;
  if (appId === "" || pem === "") {
    console.error(`${values.idName} と ${values.keyName} は 2 つで 1 組です。片方しかありません`);
    return null;
  }
  return { appId, pem, api: values.api || DEFAULT_GITHUB_API };
}

/** App の値が無い・片方だけ・リポジトリの名前が読めないときは null */
export function appFrom(values: AppValues): App | null {
  const repository = values.repository;
  if (!isRepositoryName(repository)) return null;
  const key = appKeyFrom(values);
  return key === null ? null : { ...key, repository };
}

const appValuesOf = (env: ReadTokenEnv): AppValues => ({
  idName: "GITHUB_APP_ID",
  keyName: "GITHUB_APP_PRIVATE_KEY",
  appId: env.GITHUB_APP_ID,
  pem: env.GITHUB_APP_PRIVATE_KEY,
  repository: env.GITHUB_REPOSITORY,
  api: env.GITHUB_API_URL,
});

const appOf = (env: ReadTokenEnv): App | null => appFrom(appValuesOf(env));

/**
 * App として呼ぶ口（`GET /app/hook/*` など。インストールのトークンでは読めない）の JWT。App の値が無い・鍵を読めなければ null。
 * JWT はログに出さない
 */
export async function appJwt(env: ReadTokenEnv, now: number = Date.now()): Promise<string | null> {
  const app = appKeyFrom(appValuesOf(env));
  return app === null ? null : await signJwt(app.appId, app.pem, now);
}

/**
 * App の持ち主（個人・組織）のログイン名。非公開の App は持ち主のアカウントにしか入らないので、Worker のアカウントはこれで分かる
 * （リポジトリの名前を置かない配りが、よそのアカウントのリポジトリを見分けるのに使う）。読めなければ null
 */
export const appOwner = async (
  env: ReadTokenEnv,
  fetcher: typeof fetch,
  at: { now?: number; timeoutMs?: number } = {},
): Promise<string | null> => (await appSelf(env, fetcher, at))?.owner ?? null;

/** App の持ち主と URL の名前（管理画面が、リポジトリを足す GitHub の画面を開くのに使う）。読めなければ null */
export async function appSelf(
  env: ReadTokenEnv,
  fetcher: typeof fetch,
  { now = Date.now(), timeoutMs = OWNER_TIMEOUT_MS }: { now?: number; timeoutMs?: number } = {},
): Promise<AppSelf | null> {
  const app = appKeyFrom(appValuesOf(env));
  if (app === null) return null;
  const key = `${app.appId}\n${app.api}`;
  const self = selves.get(key) ?? (await readAppSelf(app, fetcher, { now, timeoutMs }));
  if (self !== null) selves.set(key, self);
  return self;
}

/** `GET /app` の持ち主。鍵を読めない・答えから読めなければ null（答えから読めなければログに残す） */
async function readAppSelf(
  app: AppKey,
  fetcher: typeof fetch,
  { now, timeoutMs }: { now: number; timeoutMs: number },
): Promise<AppSelf | null> {
  const jwt = await signJwt(app.appId, app.pem, now);
  if (jwt === null) return null;
  const client = appClient(app, fetcher, jwt, timeoutMs);
  const found = await answerOf(() => client.request("GET /app"));
  const owner = appOwnerOf(found.json);
  if (owner === null) console.error(`App の持ち主を読めませんでした（HTTP ${found.status}）`);
  return owner === null ? null : { owner, slug: appSlugOf(found.json) };
}

type Installations = {
  list: unknown[];
  /** 終わりのページまで読んだ。false なら、list に無いことを「入っていない」と読まない */
  complete: boolean;
  /** 最後に読んだページの HTTP の status */
  status: number;
};

type InstallationsRead = {
  now?: number;
  timeoutMs?: number;
  /** true を返したページで、続きを読むのをやめる */
  enough?: (page: unknown[]) => boolean;
};

/**
 * App のインストールの一覧（`GET /app/installations`）を、次のページまで読む。App の値が無い・鍵を読めなければ null
 */
export async function appInstallations(
  env: ReadTokenEnv,
  fetcher: typeof fetch,
  { now, timeoutMs, enough }: InstallationsRead = {},
): Promise<Installations | null> {
  const jwt = await appJwt(env, now);
  if (jwt === null) return null;
  // 行き先を変える答えに、JWT を付けたまま付いていかない
  const direct: typeof fetch = (input, init) => fetcher(input, { ...init, redirect: "manual" });
  const api = env.GITHUB_API_URL || DEFAULT_GITHUB_API;
  return await readInstallations(appClient({ api }, direct, jwt, timeoutMs), enough);
}

async function readInstallations(
  client: GithubClient,
  enough: InstallationsRead["enough"] = () => false,
): Promise<Installations> {
  const read: Installations = { list: [], complete: false, status: 0 };
  for (let page = 1; page <= INSTALLATION_PAGES; page += 1) {
    const { status, json } = await answerOf(() =>
      client.request("GET /app/installations", { per_page: INSTALLATIONS_PER_PAGE, page }),
    );
    read.status = status;
    if (!Array.isArray(json)) break;
    read.list.push(...(json as unknown[]));
    read.complete = json.length < INSTALLATIONS_PER_PAGE;
    if (read.complete || enough(json)) break;
  }
  return read;
}

/**
 * App が、そのアカウントのインストールで持っている権限。App の設定（`GET /app` の permissions）でなくインストールを読むのは、
 * 権限を足しても、入れたアカウントが承認するまで、インストールの権限は前のままだから。
 * App の値が無い・鍵が違う・入っていない・GitHub が答えなければ null
 */
export async function appInstallationPermissions(
  env: ReadTokenEnv,
  fetcher: typeof fetch,
  account: string,
  { now = Date.now(), timeoutMs = OWNER_TIMEOUT_MS }: { now?: number; timeoutMs?: number } = {},
): Promise<Record<string, unknown> | null> {
  const found = await appInstallations(env, fetcher, {
    now,
    timeoutMs,
    enough: (page) => installationPermissionsOf(page, account) !== null,
  });
  if (found === null) return null;
  const permissions = installationPermissionsOf(found.list, account);
  if (permissions === null)
    console.error(`App のインストールの権限を読めませんでした（HTTP ${found.status}）`);
  return permissions;
}

/** トークンに頼む権限。関数なら、`GET /repos/{owner}/{repo}/installation` の答えから決める */
type TokenScope = AccessTokenRequest | ((installation: unknown) => AccessTokenRequest | undefined);

type Minted = { token: string; expiresAt: number };
type Unminted = { reason: string; refused: boolean };

/** App に無い権限を頼むと、GitHub はトークンを作る口で 422 を返す */
const REFUSED_STATUS = 422;

/**
 * App のインストールのトークンを作る。scope を渡すと、その権限とリポジトリに絞る。作れなければ理由の文を返す
 */
export async function mintAppToken(
  target: App,
  fetcher: typeof fetch,
  now: number,
  scope?: TokenScope,
): Promise<Minted | string> {
  const made = await mint(target, fetcher, now, scope);
  return "reason" in made ? made.reason : made;
}

async function mint(
  target: App,
  fetcher: typeof fetch,
  now: number,
  scope?: TokenScope,
): Promise<Minted | Unminted> {
  const jwt = await signJwt(target.appId, target.pem, now);
  if (jwt === null)
    return { reason: "GITHUB_APP_PRIVATE_KEY を秘密鍵として読めません", refused: false };
  const client = appClient(target, fetcher, jwt);
  const [owner = "", repo = ""] = target.repository.split("/");
  const found = await answerOf(() =>
    client.request("GET /repos/{owner}/{repo}/installation", { owner, repo }),
  );
  const installation = installationIdOf(found.json);
  if (installation === null)
    return {
      reason: `見るリポジトリに App が入っているかを読めません（HTTP ${found.status}）`,
      refused: false,
    };
  const request = typeof scope === "function" ? scope(found.json) : scope;
  const made = await answerOf(() =>
    client.request("POST /app/installations/{installation_id}/access_tokens", {
      installation_id: installation,
      ...request,
    }),
  );
  return (
    accessTokenOf(made.json) ?? {
      reason: `App のトークンを作れません（HTTP ${made.status}）`,
      refused: made.status === REFUSED_STATUS,
    }
  );
}

/** 切れる前まで使い回す。作れなければ理由をログに出し、少しの間は作り直さずに token を null で返す */
async function cachedToken(
  { app, use, scope }: { app: App; use: string; scope: TokenScope },
  fetcher: typeof fetch,
  now: number,
): Promise<Cached> {
  const key = `${app.appId}\n${app.repository}\n${app.api}\n${use}`;
  const cached = cache.get(key);
  if (cached !== undefined && now < cached.until) return cached;
  const made = await mint(app, fetcher, now, scope);
  if ("reason" in made) console.error("GitHub App のトークンを作れませんでした", use, made.reason);
  const kept: Cached =
    "reason" in made
      ? { token: null, until: now + RETRY_AFTER_MS, refused: made.refused }
      : { token: made.token, until: made.expiresAt - REFRESH_BEFORE_MS };
  cache.set(key, kept);
  return kept;
}

export type SourcedToken = {
  token: string | undefined;
  source: TokenSource;
  /** App の値があるのにトークンを作れず、個人のトークンに倒した（作れるようになれば App に戻る） */
  fellBack: boolean;
};

/**
 * GitHub を読むトークンと、その出所。App の値が片方だけ・トークンを作れないときは GITHUB_READ_TOKEN に倒す。
 * それも無ければ token は undefined（App の値があれば、次に読めるのは App なので、出所は app）
 */
export async function sourcedReadToken(
  env: ReadTokenEnv,
  fetcher: typeof fetch,
  now: number = Date.now(),
): Promise<SourcedToken> {
  const fallback = env.GITHUB_READ_TOKEN || undefined;
  const app = appOf(env);
  if (app === null) return { token: fallback, source: "personal", fellBack: false };
  const scope: TokenScope = (installation) => readTokenRequest(app.repository, installation);
  const { token } = await cachedToken({ app, use: "read", scope }, fetcher, now);
  if (token === null && fallback !== undefined)
    return { token: fallback, source: "personal", fellBack: true };
  return { token: token ?? undefined, source: "app", fellBack: false };
}

/** GitHub を読むトークン（sourcedReadToken）。無ければ undefined */
export const readToken = async (
  env: ReadTokenEnv,
  fetcher: typeof fetch,
  now: number = Date.now(),
): Promise<string | undefined> => (await sourcedReadToken(env, fetcher, now)).token;

/** refused: App にその権限が無い（やり直しても作れない）。false なら、届かない・5xx など、やり直せば作れるかもしれない */
export class UnmadeWriteToken extends Error {
  readonly refused: boolean;
  constructor(message: string, refused: boolean) {
    super(message);
    this.refused = refused;
  }
}

export type WriteTokenEnv = ReadTokenEnv & { GITHUB_WRITE_TOKEN?: string };

/**
 * GitHub に書くトークン。App があれば、permissions に絞ったインストールのトークン（書き手が bot になる）。App の値が無い・
 * トークンを作れない（App にその権限が無いときも）なら GITHUB_WRITE_TOKEN に倒す。
 * どちらも無ければ undefined。App があるのに作れず、倒す先も無いときは投げる（設定の抜けと区別して、呼ぶ側がやり直せるように）
 */
export async function writeToken(
  env: WriteTokenEnv,
  fetcher: typeof fetch,
  now: number,
  { use, permissions }: { use: string; permissions: Readonly<Record<string, "read" | "write">> },
): Promise<string | undefined> {
  const fallback = env.GITHUB_WRITE_TOKEN || undefined;
  const app = appOf(env);
  if (app === null) return fallback;
  const scope = accessTokenRequest(app.repository, permissions);
  const made = await cachedToken({ app, use: `write:${use}`, scope }, fetcher, now);
  const token = made.token ?? fallback;
  if (token) return token;
  throw new UnmadeWriteToken(
    `GitHub App の書くトークン（${use}）を作れません`,
    made.refused === true,
  );
}
