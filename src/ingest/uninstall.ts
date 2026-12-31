/**
 * よそのアカウントに入った App のインストールを消す（docs/design/repositories.md の「App のインストール」）。
 * env には、台帳の行を重ねる前の Worker の環境変数を渡す（重ねた後は、残すアカウントと止め札が行のものになる）
 */
import { isPaused } from "../director/contract.ts";
import { githubClient, type GithubClient } from "../github/client.ts";
import { answerOf, appInstallations, appJwt, type ReadTokenEnv } from "../github/read-token.ts";
import { ownerOf } from "./core/foreign-account.ts";
import {
  appOwnerIdOf,
  type Installed,
  installedOf,
  type Keepers,
  pickRemovals,
} from "./core/uninstall.ts";

type UninstallEnv = ReadTokenEnv & { GITHUB_ACCOUNT?: string; DIRECTOR_MODE?: string };

/** 順に 10 件まで消すので、答えが遅くても、後のリポジトリの仕事を長く待たせない */
const TIMEOUT_MS = 5000;

function loginsOf(env: UninstallEnv): ReadonlySet<string> {
  const logins = [ownerOf(env.GITHUB_REPOSITORY ?? ""), ownerOf(env.GITHUB_ACCOUNT ?? "")];
  return new Set(logins.filter((login) => login !== ""));
}

/** App として呼ぶ口。App の値が無い・鍵を読めなければ null */
async function appApi(env: UninstallEnv, fetcher: typeof fetch): Promise<GithubClient | null> {
  const token = await appJwt(env);
  if (token === null) return null;
  return githubClient({
    token,
    // 行き先を変える答えに、JWT を付けたまま付いていかない
    fetcher: (input, init) => fetcher(input, { ...init, redirect: "manual" }),
    userAgent: "routines-metrics",
    baseUrl: env.GITHUB_API_URL || undefined,
    timeoutMs: TIMEOUT_MS,
  });
}

/**
 * 消さないアカウント。App の持ち主は、控え（appSelf）を使わずに読み直す（名前の変更や App の移転の後に、
 * 古い控えで消さないため）。読めなければ null で、呼び手は何も消さない
 */
async function keepersOf(env: UninstallEnv, api: GithubClient): Promise<Keepers | null> {
  const { status, json } = await answerOf(() => api.request("GET /app"));
  const appOwnerId = appOwnerIdOf(json);
  if (appOwnerId === null) {
    console.error(`App の持ち主の ID を読めないので、インストールを消しません（HTTP ${status}）`);
    return null;
  }
  return { appOwnerId, logins: loginsOf(env) };
}

/** 404 は、もう無いものとして成功に数える */
async function uninstall(api: GithubClient, { id, account }: Installed): Promise<void> {
  const { status } = await answerOf(() =>
    api.request("DELETE /app/installations/{installation_id}", { installation_id: id }),
  );
  const shown = { installation: id, account: account.login, status };
  if (status === 204 || status === 404)
    console.log("よそのアカウントの App のインストールを消しました", shown);
  else console.error("よそのアカウントの App のインストールを消せませんでした", shown);
}

/** 毎時の仕事: よそのアカウントのインストールを消す */
export async function uninstallForeign(
  env: UninstallEnv,
  now: number,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<void> {
  if (isPaused(env.DIRECTOR_MODE)) return;
  const api = await appApi(env, fetcher);
  const keepers = api === null ? null : await keepersOf(env, api);
  if (api === null || keepers === null) return;
  // 消すとページがずれるので、読み終えてから消す。読み切れなくても、1 件ずつ決められるので、読めた分は消す
  const found = await appInstallations(env, fetcher);
  if (found === null) return;
  if (!found.complete)
    console.error(`App のインストールの一覧を読み切れませんでした（HTTP ${found.status}）`);
  const installed = found.list.map(installedOf).filter((one) => one !== null);
  for (const one of pickRemovals(installed, keepers, now)) await uninstall(api, one);
}
