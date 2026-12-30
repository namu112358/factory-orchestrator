import { login } from "../flow/core/person.ts";
import { GITHUB_API_VERSION } from "../github/api.ts";
import type { Relation, Seen } from "./view.ts";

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
/** 1 つのインストール先で読むのは 1,000 件まで。越えた分は、見られないものとして扱う */
const MAX_REPOSITORY_PAGES = 10;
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

type Account = { name: string; relation: Relation };

/**
 * GET /user/installations は、個人のアカウントのインストール先を、本人のほか、リポジトリのコラボレーターにも返す。
 * 知らない種類のアカウントは、本人でなければ入れない
 */
function relationOf(type: unknown, isSelf: boolean): Relation | null {
  if (type === "Organization") return "organization";
  if (isSelf) return "self";
  return type === "User" ? "collaborator" : null;
}

function accountOf(installation: unknown, self: string): Account | null {
  const account = isRecord(installation) ? installation["account"] : null;
  if (!isRecord(account)) return null;
  const name = login(account["login"])?.toLowerCase() ?? null;
  const relation = relationOf(account["type"], name === self.toLowerCase());
  return name === null || relation === null ? null : { name, relation };
}

type Listing = { path: string; key: "installations" | "repositories"; maxPages: number };

/** 読めなかったときは投げる。空の並びで返すと、入れるアカウント・見られるリポジトリの欠けた控えが期限まで残る */
async function listAll(
  env: LoginEnv,
  token: string,
  { path, key, maxPages }: Listing,
  fetcher: typeof fetch,
): Promise<unknown[]> {
  const found: unknown[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const url = `${apiUrl(env)}${path}?per_page=100&page=${page}`;
    const body = await json(await fetcher(url, asUser(token)));
    const list: unknown = body?.[key];
    if (!Array.isArray(list)) throw new Error(`GitHub の ${key} を読めませんでした`);
    found.push(...(list as unknown[]));
    if (list.length < 100) break;
  }
  return found;
}

const nameOf = (repository: unknown): string | null => {
  const name = isRecord(repository) ? repository["full_name"] : null;
  return typeof name === "string" ? name.toLowerCase() : null;
};

const allows = (repository: unknown, permission: "admin" | "push"): boolean => {
  const permissions = isRecord(repository) ? repository["permissions"] : null;
  return isRecord(permissions) && permissions[permission] === true;
};

const namesOf = (repositories: readonly unknown[]): string[] =>
  repositories.map(nameOf).filter((name) => name !== null);

/**
 * コラボレーターには、書き込めるリポジトリだけを残す（公開のリポジトリは、だれでも読めるため）。設定は任せないので、
 * GitHub が admin と答えても、管理するものは無しにする。組織のオーナーは、GitHub がどのリポジトリでも admin と答える
 */
const seenBy = (relation: Relation, list: readonly unknown[]): Seen =>
  relation === "collaborator"
    ? { relation, repositories: namesOf(list.filter((one) => allows(one, "push"))), admin: [] }
    : {
        relation,
        repositories: namesOf(list),
        admin: namesOf(list.filter((one) => allows(one, "admin"))),
      };

/** その人が、そのインストール先で見られるリポジトリ。止めてあるインストール先は、GitHub が中を答えない */
async function repositoriesOf(
  env: LoginEnv,
  token: string,
  installation: unknown,
  fetcher: typeof fetch,
): Promise<unknown[]> {
  const { id, suspended_at: suspended } = isRecord(installation) ? installation : {};
  if (typeof suspended === "string") return [];
  if (typeof id !== "number") throw new Error("インストール先の ID がありません");
  const listing: Listing = {
    path: `/user/installations/${id}/repositories`,
    key: "repositories",
    maxPages: MAX_REPOSITORY_PAGES,
  };
  return await listAll(env, token, listing, fetcher);
}

async function accountsOf(
  env: LoginEnv,
  token: string,
  self: string,
  fetcher: typeof fetch,
): Promise<Map<string, Seen>> {
  const listing: Listing = {
    path: "/user/installations",
    key: "installations",
    maxPages: MAX_PAGES,
  };
  const found = new Map<string, Seen>();
  for (const installation of await listAll(env, token, listing, fetcher)) {
    const account = accountOf(installation, self);
    if (account === null) continue;
    const list = await repositoriesOf(env, token, installation, fetcher);
    const seen = seenBy(account.relation, list);
    // 見られるリポジトリの無いコラボレーターは、アカウントにも入れない
    if (seen.relation === "collaborator" && seen.repositories.length === 0) continue;
    found.set(account.name, seen);
  }
  return found;
}

/** `repositories` は、入れるアカウントごとの、その人が見られるリポジトリ */
export type Person = { login: string; repositories: Map<string, Seen> };

/** code を、名前・アカウント・見られるリポジトリに替える。読めなければ null（トークンは、ここの外へ出さない） */
export async function whoIs(
  env: LoginEnv,
  code: string,
  redirectUri: string,
  fetcher: typeof fetch,
): Promise<Person | null> {
  try {
    const token = await exchange(env, code, redirectUri, fetcher);
    if (token === null) return null;
    const user = await json(await fetcher(`${apiUrl(env)}/user`, asUser(token)));
    const name = login(user?.["login"]);
    if (name === null) return null;
    return { login: name, repositories: await accountsOf(env, token, name, fetcher) };
  } catch (error) {
    console.error("GitHub でのログインを確かめられませんでした", error);
    return null;
  }
}
