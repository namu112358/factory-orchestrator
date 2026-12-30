// オーケストレーターが入っているかを、本体の Worker の `GET /installed` に聞く。答えは 1 行の JSON で標準出力に出す。
// 別のプロセスにするのは、代理を通す環境変数（NODE_USE_ENV_PROXY）を、代わりに動かすフックにまで渡さないため。

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** bridge.mjs がこのプロセスを待つ時間（ASK_LIMIT_MS）より先に諦める */
const ASK_TIMEOUT_MS = 5_000;

/**
 * @param {string} worker 環境の値に、リポジトリの頭（`/r/<owner>/<name>`）まで入れてあることがある
 * @param {string} repository
 * @param {typeof fetch} send
 * @returns {Promise<{ state: "yes" | "no" | "unknown", reason?: string }>}
 */
export async function askInstalled(worker, repository, send = fetch) {
  const root = worker.replace(/(?:\/r\/[^/]+\/[^/]+)?\/?$/u, "");
  try {
    const response = await send(`${root}/r/${repository}/installed`, {
      redirect: "error",
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    if (response.status === 404) return { state: "no" };
    if (!response.ok) return { state: "unknown", reason: `HTTP ${response.status}` };
    return { state: (await response.json()).installed === true ? "yes" : "no" };
  } catch (error) {
    return { state: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const answer = await askInstalled(process.env.FACTORY_WORKER_URL ?? "", process.argv[2] ?? "");
  process.stdout.write(JSON.stringify(answer));
}
