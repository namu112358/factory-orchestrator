import { byCodeUnit } from "../flow/core/order.ts";
import { login } from "../flow/core/person.ts";
import { GITHUB_API_VERSION } from "../github/api.ts";

/**
 * GitHub でのログイン（GitHub App の、人の認可）。Cloudflare Access の印はメールアドレスしか持たず、GitHub のログイン名と
 * 所属を確かめられないので、名前とアカウントは GitHub に聞く（docs/design/console.md）。
 * アカウントは「その人が入れる、この App のインストール先」。App を入れていないアカウントの口は、登録させない
 */
export type LoginEnv = {
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_API_URL?: string;
  GITHUB_WEB_URL?: string;
};

const webUrl = (env: LoginEnv): string => (env.GITHUB_WEB_URL ?? "").trim() || "https://github.com";
const apiUrl = (env: LoginEnv): string =>
  (env.GITHUB_API_URL ?? "").trim() || "https://api.github.com";

/** 1 人が入れるインストール先は多くないので、読むのは 3 ページ（300 件）まで */
const MAX_PAGES = 3;
const TIMEOUT_MS = 10_000;

export function authorizeUrl(env: LoginEnv, state: string, redirectUri: string): string | null {
  const id = (env.GITHUB_APP_CLIENT_ID ?? "").trim();
  if (id === "") return null;
  const url = new URL(`${webUrl(env)}/login/oauth/authorize`);
  url.searchParams.set("client_id", id);
  url.searchParams.set("state", state);
  url.searchParams.set("redirect_uri", redirectUri);
  return url.href;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function json(response: Response): Promise<Record<string, unknown> | null> {
  if (!response.ok) return null;
  const body: unknown = await response.json();
  return isRecord(body) ? body : null;
}

async function exchange(
  env: LoginEnv,
  code: string,
  redirectUri: string,
  fetcher: typeof fetch,
): Promise<string | null> {
  const response = await fetcher(`${webUrl(env)}/login/oauth/access_token`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_APP_CLIENT_ID,
      client_secret: env.GITHUB_APP_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: "manual",
  });
  const token = (await json(response))?.["access_token"];
  return typeof token === "string" && token !== "" ? token : null;
}

const asUser = (token: string) => ({
  headers: {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": GITHUB_API_VERSION,
    "user-agent": "factory-console",
  },
  signal: AbortSignal.timeout(TIMEOUT_MS),
  redirect: "manual" as const,
});

/**
 * 個人のアカウントは本人だけ。GET /user/installations は、リポジトリの共同作業者にもそのインストール先を返すので、
 * 名前が同じときだけ入れる（組織は、答えに載っていれば入れる）
 */
const accountOf = (installation: unknown, self: string): string | null => {
  const account = isRecord(installation) ? installation["account"] : null;
  if (!isRecord(account)) return null;
  const name = login(account["login"])?.toLowerCase() ?? null;
  if (account["type"] === "Organization") return name;
  return name === self.toLowerCase() ? name : null;
};

/** 読めなかったときは投げる。空の並びで返すと、入れるアカウントの無い控えが期限まで残る */
async function installationsOn(
  env: LoginEnv,
  token: string,
  page: number,
  fetcher: typeof fetch,
): Promise<unknown[]> {
  const url = `${apiUrl(env)}/user/installations?per_page=100&page=${page}`;
  const body = await json(await fetcher(url, asUser(token)));
  const list: unknown = body?.["installations"];
  if (!Array.isArray(list)) throw new Error("インストール先を読めませんでした");
  return list;
}

async function accountsOf(
  env: LoginEnv,
  token: string,
  self: string,
  fetcher: typeof fetch,
): Promise<string[]> {
  const found: (string | null)[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const list = await installationsOn(env, token, page, fetcher);
    found.push(...list.map((installation) => accountOf(installation, self)));
    if (list.length < 100) break;
  }
  const names = found.filter((account) => account !== null);
  return [...new Set(names)].toSorted(byCodeUnit);
}

/** code を名前とアカウントに替える。読めなければ null（トークンは、ここの外へ出さない） */
export async function whoIs(
  env: LoginEnv,
  code: string,
  redirectUri: string,
  fetcher: typeof fetch,
): Promise<{ login: string; accounts: string[] } | null> {
  try {
    const token = await exchange(env, code, redirectUri, fetcher);
    if (token === null) return null;
    const user = await json(await fetcher(`${apiUrl(env)}/user`, asUser(token)));
    const name = login(user?.["login"]);
    if (name === null) return null;
    return { login: name, accounts: await accountsOf(env, token, name, fetcher) };
  } catch (error) {
    console.error("GitHub でのログインを確かめられませんでした", error);
    return null;
  }
}
