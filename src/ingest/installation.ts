import { isPaused } from "../director/contract.ts";
import { appOwner } from "../github/read-token.ts";
import {
  installationChange,
  labelSetupRequest,
  modeOnInstall,
  type InstallationChange,
} from "../repository/core/installation.ts";
import { addRepositories, pauseRepositories } from "../repository/registry.ts";
import { ownerOf } from "./core/foreign-account.ts";
import { foreignAmong } from "./foreign.ts";
import { uninstallCreated } from "./uninstall.ts";

type InstallationEnv = {
  DB: D1Database;
  GITHUB_SYNC_QUEUE: Pick<Queue, "send">;
  GITHUB_REPOSITORY?: string;
  GITHUB_ACCOUNT?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_API_URL?: string;
  DIRECTOR_MODE?: string;
};

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

const ownOf = (env: InstallationEnv): string => (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase();

/**
 * Worker のアカウント。環境変数のリポジトリがあればその持ち主（GitHub を呼ばない）、無ければ App の持ち主。
 * 読めなければ null
 */
async function accountOf(env: InstallationEnv, fetcher: typeof fetch): Promise<string | null> {
  const account = ownerOf(ownOf(env));
  if (account !== "") return account;
  return (await appOwner(env, fetcher))?.toLowerCase() ?? null;
}

/**
 * 環境変数のリポジトリは台帳に足さない（行を足すと行が勝ち、動いているリポジトリが影になる）。
 * Worker のアカウントと違うアカウントのリポジトリも足さない（Worker はアカウントごとに 1 つ。App を誤って公開にしても、
 * よそのアカウントが入れたリポジトリを読みに行かない）
 */
function toAdd(change: InstallationChange, env: InstallationEnv, account: string): string[] {
  const own = ownOf(env);
  return change.add.filter((repository) => {
    const name = repository.toLowerCase();
    return name !== own && ownerOf(name) === account;
  });
}

/** 積めなくても、足した行は残す（ラベルは、人がスクリプトでも作れる） */
async function requestLabels(env: InstallationEnv, added: readonly string[]): Promise<void> {
  for (const repository of added) {
    try {
      await env.GITHUB_SYNC_QUEUE.send(labelSetupRequest(repository));
    } catch (error) {
      console.error("流れのラベルを作る頼みを積めませんでした", repository, error);
    }
  }
}

/**
 * 個人のアカウントに入れたリポジトリを、ログイン中の持ち主の控え（管理画面の console_views）に足し、読み込み直すだけで出るようにする。
 * 足すのは、間柄が本人（self）の控えだけ。本人は自分のリポジトリを必ず見られて Admin でもあるので、GitHub に聞かずに足せる
 * （コラボレーターと組織では、だれが見られるかが分からないので足さない。初めて App を入れたアカウントには控えの行が無く、足せない）。
 * 書けなくても台帳の行は残す（ログインし直せば出る）
 */
async function showToOwner(
  db: D1Database,
  { person }: InstallationChange,
  repositories: readonly string[],
): Promise<void> {
  const own = repositories.filter((repository) => ownerOf(repository) === person);
  if (own.length === 0) return;
  try {
    await db
      .prepare(
        `UPDATE console_views SET
           repositories = (
             SELECT json_group_array(value) FROM (
               SELECT value FROM json_each(console_views.repositories)
               UNION SELECT lower(value) FROM json_each(?2))),
           admin_repositories = (
             SELECT json_group_array(value) FROM (
               SELECT value FROM json_each(console_views.admin_repositories)
               UNION SELECT lower(value) FROM json_each(?2)))
         WHERE account = ?1 AND relation = 'self'`,
      )
      .bind(person, JSON.stringify(own))
      .run();
  } catch (error) {
    console.error("入れたリポジトリを、管理画面の控えに足せませんでした", error);
  }
}

async function record(
  env: InstallationEnv,
  change: InstallationChange,
  { adding, removing, delivery }: { adding: string[]; removing: string[]; delivery: string },
): Promise<Response> {
  try {
    const now = Date.now();
    const mode = modeOnInstall(adding.length, isPaused(env.DIRECTOR_MODE));
    const added = await addRepositories(env.DB, adding, mode, now);
    await showToOwner(env.DB, change, adding);
    if (mode === "shadow") await requestLabels(env, added);
    const paused = await pauseRepositories(env.DB, removing, now);
    console.log("App のインストールの出来事で、台帳を書き換えました", delivery, { added, paused });
    return json({ stored: false, added, paused });
  } catch (error) {
    console.error("App のインストールの出来事で、台帳を書けませんでした", delivery, error);
    return json({ error: "リポジトリの台帳に書けませんでした" }, 500);
  }
}

/** 台帳に足すもの・止めるものと、よそのアカウントなので止めないもの。Worker のアカウントを読めなければ null */
async function splitChange(
  env: InstallationEnv,
  change: InstallationChange,
  fetcher: typeof fetch,
): Promise<{ adding: string[]; removing: string[]; foreign: ReadonlySet<string> } | null> {
  // 足すものが無ければ、足す先のアカウントは要らない（外すものは foreignAmong が確かめる）
  const account = change.add.length === 0 ? "" : await accountOf(env, fetcher);
  if (account === null) return null;
  const foreign = await foreignAmong(env, change.remove, fetcher);
  if (foreign === null) return null;
  const removing = change.remove.filter((repository) => !foreign.has(repository));
  return { adding: toAdd(change, env, account), removing, foreign };
}

async function updateLedger(
  env: InstallationEnv,
  change: InstallationChange,
  { delivery, fetcher }: { delivery: string; fetcher: typeof fetch },
): Promise<Response> {
  const split = await splitChange(env, change, fetcher);
  if (split === null) {
    console.error("Worker のアカウントを読めないので、台帳を書けません", delivery);
    return json({ error: "App の持ち主を読めませんでした" }, 503);
  }
  if (split.foreign.size > 0)
    console.warn("よそのアカウントのリポジトリは、台帳で止めません", delivery, [...split.foreign]);
  return record(env, change, { ...split, delivery });
}

/**
 * App のインストールの出来事で、台帳にリポジトリを足す・止める。Worker の App（GITHUB_APP_ID）の出来事だけを受ける
 * （App を使っていない配りは、台帳を人が書く）。よそのアカウントに入った出来事なら、台帳に進まずにそのインストールを消す。
 * Worker のアカウントを読めない・台帳に書けなければ、何も書かずに失敗を返す
 * （GitHub は送り直さないので、App の画面の配送の一覧から送り直すか、人が行を足す）
 */
export async function handleInstallation(
  env: InstallationEnv,
  { delivery, event, payload }: { delivery: string; event: string; payload: unknown },
  fetcher: typeof fetch,
): Promise<Response> {
  const change = installationChange(event, payload);
  if (change === null) return json({ stored: false, skipped: true });
  const app = (env.GITHUB_APP_ID ?? "").trim();
  if (app === "" || String(change.appId) !== app) {
    console.warn("この Worker の App でないインストールの出来事です", delivery);
    return json({ stored: false, ignored: "other-app" });
  }
  if (await uninstallCreated(env, { event, payload }, fetcher))
    return json({ stored: false, added: [], paused: [] });
  return updateLedger(env, change, { delivery, fetcher });
}
