/**
 * `/done` の pull_request から、PR を作る App（GITHUB_PR_APP_ID・GITHUB_PR_APP_PRIVATE_KEY）で係の draft の PR を作る。
 * トークンは呼ぶたびに、Pull requests の書き込みだけに絞って作る（PR を作るのは 1 回の実装で 1 回なので、控えない）。
 */
import { accessTokenRequest } from "../github/core/app-token.ts";
import { appFrom, callGithub, mintAppToken } from "../github/read-token.ts";
import {
  createdPullNumber,
  OPEN_PULL_PERMISSIONS,
  openPullBody,
  openPullNumber,
  type PrAppEnv,
  type PullRequestInput,
} from "./core/open-pull.ts";
import type { Deps } from "./deps.ts";

export type OpenPullEnv = PrAppEnv & { GITHUB_REPOSITORY?: string; GITHUB_API_URL?: string };

type OpenPullResult = { ok: true; number: number } | { ok: false; reason: string };

/**
 * PR を作る。同じブランチの PR がもう開いていれば（GitHub は 422 で断る。`/done` の呼び直しなど）、その PR を作ったものとする。
 * 作れなければ理由の文を返す（App の値・トークン・GitHub の答え）
 */
export async function openPull(
  env: OpenPullEnv,
  deps: Deps,
  input: PullRequestInput,
  base: string,
): Promise<OpenPullResult> {
  const app = appFrom({
    idName: "GITHUB_PR_APP_ID",
    keyName: "GITHUB_PR_APP_PRIVATE_KEY",
    appId: env.GITHUB_PR_APP_ID,
    pem: env.GITHUB_PR_APP_PRIVATE_KEY,
    repository: env.GITHUB_REPOSITORY,
    api: env.GITHUB_API_URL,
  });
  if (app === null)
    return { ok: false, reason: "PR を作る App の値か GITHUB_REPOSITORY がありません" };
  const minted = await mintAppToken(
    app,
    deps.fetch,
    deps.now(),
    accessTokenRequest(app.repository, OPEN_PULL_PERMISSIONS),
  );
  if (typeof minted === "string") return { ok: false, reason: minted };
  const pulls = `${app.api}/repos/${app.repository}/pulls`;
  const made = await callGithub(deps.fetch, pulls, minted.token, {
    method: "POST",
    body: openPullBody(input, base),
  });
  const created = createdPullNumber(made.json);
  if (created !== null) return { ok: true, number: created };
  if (made.status !== 422) return { ok: false, reason: `PR を作れません（HTTP ${made.status}）` };
  const owner = app.repository.slice(0, app.repository.indexOf("/"));
  const query = new URLSearchParams({ head: `${owner}:${input.head}`, base, state: "open" });
  const listed = await callGithub(deps.fetch, `${pulls}?${query}`, minted.token, { method: "GET" });
  const found = openPullNumber(listed.json);
  return found === null
    ? { ok: false, reason: "PR を作れません（HTTP 422。同じブランチの開いた PR もありません）" }
    : { ok: true, number: found };
}
