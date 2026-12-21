import {
  installationChange,
  modeOnInstall,
  type InstallationChange,
} from "../repository/core/installation.ts";
import { addRepositories, pauseRepositories } from "../repository/registry.ts";

type InstallationEnv = { DB: D1Database; GITHUB_REPOSITORY?: string; GITHUB_APP_ID?: string };

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

/** 環境変数のリポジトリは台帳に足さない（行を足すと行が勝ち、動いているリポジトリが影になる） */
function toAdd(change: InstallationChange, env: InstallationEnv): string[] {
  const own = (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase();
  return change.add.filter((repository) => repository.toLowerCase() !== own);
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
    const added = await addRepositories(env.DB, adding, modeOnInstall(adding.length), now);
    const paused = await pauseRepositories(env.DB, change.remove, now);
    console.log("App のインストールの出来事で、台帳を書き換えました", delivery, { added, paused });
    return json({ stored: false, added, paused });
  } catch (error) {
    console.error("App のインストールの出来事で、台帳を書けませんでした", delivery, error);
    return json({ error: "リポジトリの台帳に書けませんでした" }, 500);
  }
}
