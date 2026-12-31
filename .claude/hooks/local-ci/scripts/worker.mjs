// 本体の Worker に、リポジトリの Local CI のモードを聞く。

import { git } from "./refs.mjs";

const REMOTE = /[/:](?<name>[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u;

/** origin の `<owner>/<name>` @param {string} root */
export const repositoryAt = (root) =>
  REMOTE.exec(git(root, "remote", "get-url", "origin") ?? "")?.groups?.name;

/**
 * 本体の Worker の `GET /local-ci`（台帳に無ければ 404）
 * @param {string} worker 環境の値に、リポジトリの頭（`/r/<owner>/<name>`）まで入れてあることがある
 * @param {string} name
 * @param {RequestInit} init
 * @param {typeof fetch} send
 */
export async function observes(worker, name, init, send) {
  const base = worker.replace(/(?:\/r\/[^/]+\/[^/]+)?\/?$/u, "");
  const answer = await send(`${base}/r/${name}/local-ci`, init);
  if (!answer.ok && answer.status !== 404) throw new Error(`HTTP ${answer.status}`);
  return answer.ok && (await answer.json()).mode === "observe";
}
