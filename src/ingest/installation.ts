import { isPaused } from "../director/contract.ts";
import {
  installationChange,
  labelSetupRequest,
  modeOnInstall,
  type InstallationChange,
} from "../repository/core/installation.ts";
import { addRepositories, pauseRepositories } from "../repository/registry.ts";

type InstallationEnv = {
  DB: D1Database;
  GITHUB_SYNC_QUEUE: Pick<Queue, "send">;
  GITHUB_REPOSITORY?: string;
  GITHUB_APP_ID?: string;
  DIRECTOR_MODE?: string;
};

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

const ownerOf = (repository: string): string => repository.split("/")[0]?.toLowerCase() ?? "";

/**
 * 環境変数のリポジトリは台帳に足さない（行を足すと行が勝ち、動いているリポジトリが影になる）。
 * 環境変数のリポジトリと違うアカウントのリポジトリも足さない（Worker はアカウントごとに 1 つ。App を誤って公開にしても、
 * よそのアカウントが入れたリポジトリを読みに行かない）。アカウントが分からない配りは、何も足さない
 */
function toAdd(change: InstallationChange, env: InstallationEnv): string[] {
  const own = (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase();
  const account = ownerOf(own);
  if (account === "") return [];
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
 * App のインストールの出来事で、台帳にリポジトリを足す・止める。Worker の App（GITHUB_APP_ID）の出来事だけを受ける
 * （App を使っていない配りは、台帳を人が書く）。台帳に書けなければ 500（GitHub は送り直さないので、App の画面の
 * 配送の一覧から送り直すか、人が行を足す）
 */
export async function handleInstallation(
  env: InstallationEnv,
  delivery: string,
  event: string,
  payload: unknown,
): Promise<Response> {
  const change = installationChange(event, payload);
  if (change === null) return json({ stored: false, skipped: true });
  const app = (env.GITHUB_APP_ID ?? "").trim();
  if (app === "" || String(change.appId) !== app) {
    console.warn("この Worker の App でないインストールの出来事です", delivery);
    return json({ stored: false, ignored: "other-app" });
  }
  const adding = toAdd(change, env);
  try {
    const now = Date.now();
    const mode = modeOnInstall(adding.length, isPaused(env.DIRECTOR_MODE));
    const added = await addRepositories(env.DB, adding, mode, now);
    if (mode === "shadow") await requestLabels(env, added);
    const paused = await pauseRepositories(env.DB, change.remove, now);
    console.log("App のインストールの出来事で、台帳を書き換えました", delivery, { added, paused });
    return json({ stored: false, added, paused });
  } catch (error) {
    console.error("App のインストールの出来事で、台帳を書けませんでした", delivery, error);
    return json({ error: "リポジトリの台帳に書けませんでした" }, 500);
  }
}
