/**
 * GitHub を読むトークンを決める。GitHub App（GITHUB_APP_ID・GITHUB_APP_PRIVATE_KEY）があれば、見るリポジトリのインストールの
 * トークンを作って使い、無ければ GITHUB_READ_TOKEN を使う。非公開のリポジトリのチェックの結果は、fine-grained の個人の
 * トークンでは読めず、App の Checks の read が要る（docs/runbooks/setup.md）。
 * 係の PR を作る App のトークン（src/dispatch/open-pull.ts）も、同じ作り方（mintAppToken）で作る。
 */
import { RequestError } from "@octokit/request-error";

import { type GithubClient, githubClient } from "./client.ts";
import {
  accessTokenOf,
  type AccessTokenRequest,
  installationIdOf,
  isRepositoryName,
  jwtOf,
  jwtSigningInput,
  pkcs8Of,
} from "./core/app-token.ts";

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
/** 作れなかった後、もう一度試すまでの間（見直しのたびに GitHub を呼ばない。外への呼び出しの上限のため） */
const RETRY_AFTER_MS = 60_000;

type Cached = { token: string | null; until: number };

/** isolate ごとの控え。鍵は App・リポジトリ・API の URL（トークンは 1 時間で切れる） */
const cache = new Map<string, Cached>();

/** 試験が控えを空にする */
export const forgetReadTokens = (): void => cache.clear();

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
    const input = jwtSigningInput(appId, now);
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(input),
    );
    return jwtOf(input, new Uint8Array(signature));
  } catch {
    return null;
  }
}

/** App の JWT かインストールのトークンで GitHub を呼ぶ Octokit */
export const appClient = (target: App, fetcher: typeof fetch, token: string): GithubClient =>
  githubClient({
    token,
    fetcher,
    userAgent: "routines-metrics",
    baseUrl: target.api,
    timeoutMs: TIMEOUT_MS,
  });

/** 1 回呼んだ答え。2xx でなければ json は undefined、届かなければ status は 0（答えの本文はログに出さない） */
export async function answerOf(
  call: () => Promise<{ status: number; data: unknown }>,
): Promise<{ status: number; json: unknown }> {
  try {
    const { status, data } = await call();
    return { status, json: data };
  } catch (error) {
    const status = error instanceof RequestError ? (error.response?.status ?? 0) : 0;
    return { status, json: undefined };
  }
}

type App = { appId: string; pem: string; api: string; repository: string };

type AppValues = {
  idName: string;
  keyName: string;
  appId: string | undefined;
  pem: string | undefined;
  repository: string | undefined;
  api: string | undefined;
};

/** App の値が無い・片方だけ・リポジトリの名前が読めないときは null（片方だけなら、名前を出してログに残す） */
export function appFrom(values: AppValues): App | null {
  const appId = values.appId?.trim() ?? "";
  const pem = values.pem ?? "";
  if (appId === "" && pem === "") return null;
  if (appId === "" || pem === "") {
    console.error(`${values.idName} と ${values.keyName} は 2 つで 1 組です。片方しかありません`);
    return null;
  }
  const repository = values.repository;
  if (!isRepositoryName(repository)) return null;
  return { appId, pem, repository, api: values.api || DEFAULT_GITHUB_API };
}

const appOf = (env: ReadTokenEnv): App | null =>
  appFrom({
    idName: "GITHUB_APP_ID",
    keyName: "GITHUB_APP_PRIVATE_KEY",
    appId: env.GITHUB_APP_ID,
    pem: env.GITHUB_APP_PRIVATE_KEY,
    repository: env.GITHUB_REPOSITORY,
    api: env.GITHUB_API_URL,
  });

/**
 * App のインストールのトークンを作る。request（core の accessTokenRequest で作る）を渡すと、その権限とリポジトリに絞る。
 * 作れなければ理由の文を返す
 */
export async function mintAppToken(
  target: App,
  fetcher: typeof fetch,
  now: number,
  request?: AccessTokenRequest,
): Promise<{ token: string; expiresAt: number } | string> {
  const jwt = await signJwt(target.appId, target.pem, now);
  if (jwt === null) return "GITHUB_APP_PRIVATE_KEY を秘密鍵として読めません";
  const client = appClient(target, fetcher, jwt);
  const [owner = "", repo = ""] = target.repository.split("/");
  const found = await answerOf(() =>
    client.request("GET /repos/{owner}/{repo}/installation", { owner, repo }),
  );
  const installation = installationIdOf(found.json);
  if (installation === null)
    return `見るリポジトリに App が入っているかを読めません（HTTP ${found.status}）`;
  const made = await answerOf(() =>
    client.request("POST /app/installations/{installation_id}/access_tokens", {
      installation_id: installation,
      ...request,
    }),
  );
  return accessTokenOf(made.json) ?? `App のトークンを作れません（HTTP ${made.status}）`;
}

/**
 * GitHub を読むトークン。App のトークンは切れる前まで使い回す。App の値が片方だけ・トークンを作れないときは、理由をログに出して
 * GITHUB_READ_TOKEN に倒す（それも無ければ undefined）
 */
export async function readToken(
  env: ReadTokenEnv,
  fetcher: typeof fetch,
  now: number = Date.now(),
): Promise<string | undefined> {
  const fallback = env.GITHUB_READ_TOKEN || undefined;
  const app = appOf(env);
  if (app === null) return fallback;
  const key = `${app.appId}\n${app.repository}\n${app.api}`;
  const cached = cache.get(key);
  if (cached !== undefined && now < cached.until) return cached.token ?? fallback;
  const made = await mintAppToken(app, fetcher, now);
  if (typeof made === "string") {
    console.error("GitHub App のトークンを作れませんでした", made);
    cache.set(key, { token: null, until: now + RETRY_AFTER_MS });
    return fallback;
  }
  cache.set(key, { token: made.token, until: made.expiresAt - REFRESH_BEFORE_MS });
  return made.token;
}
