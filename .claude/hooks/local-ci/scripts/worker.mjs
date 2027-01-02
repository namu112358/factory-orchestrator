// 本体の Worker に、リポジトリの Local CI のモードを聞く。

import { git } from "./refs.mjs";

const REMOTE = /[/:](?<name>[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u;

/** origin の `<owner>/<name>` @param {string} root */
export const repositoryAt = (root) =>
  REMOTE.exec(git(root, "remote", "get-url", "origin") ?? "")?.groups?.name;

/**
 * 本体の Worker の、リポジトリごとの口に聞く
 * @param {string} worker 環境の値に、リポジトリの頭（`/r/<owner>/<name>`）まで入れてあることがある
 * @param {string} path `<owner>/<name>/<口>`
 * @param {RequestInit} init
 * @param {typeof fetch} send
 */
export const askWorker = (worker, path, init, send) =>
  send(`${worker.replace(/(?:\/r\/[^/]+\/[^/]+)?\/?$/u, "")}/r/${path}`, init);

/**
 * 本体の Worker の `GET /local-ci`（台帳に無ければ 404）
 * @param {string} worker
 * @param {string} name
 * @param {RequestInit} init
 * @param {typeof fetch} send
 */
export async function observes(worker, name, init, send) {
  const answer = await askWorker(worker, `${name}/local-ci`, init, send);
  if (!answer.ok && answer.status !== 404) throw new Error(`HTTP ${answer.status}`);
  return answer.ok && (await answer.json()).mode === "observe";
}
