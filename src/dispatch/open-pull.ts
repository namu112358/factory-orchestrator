/**
 * `/done` の pull_request から、PR を作る App（GITHUB_PR_APP_ID と、その秘密鍵。core/open-pull.ts の prAppKey）で係の draft の PR を作る。
 * トークンは呼ぶたびに、Pull requests の書き込みだけに絞って作る（PR を作るのは 1 回の実装で 1 回なので、控えない）。
 */
import { accessTokenRequest } from "../github/core/app-token.ts";
import { appFrom, callGithub, mintAppToken } from "../github/read-token.ts";
import {
  createdPullNumber,
  OPEN_PULL_PERMISSIONS,
  openPullBody,
  openPullNumber,
  prAppKey,
  type PrAppEnv,
  type PullRequestInput,
} from "./core/open-pull.ts";
import { assigned } from "./core/pull-people.ts";
import type { Deps } from "./deps.ts";

export type OpenPullEnv = PrAppEnv & { GITHUB_API_URL?: string };

/** assignment: 担当者を足した結果（足す人を渡したときだけ）。status は GitHub の答え（届かなければ 0） */
type OpenPullResult =
  | { ok: true; number: number; assignment?: { status: number; assigned: boolean } }
  | { ok: false; reason: string };

/**
 * PR を作る。同じブランチの PR がもう開いていれば（GitHub は 422 で断る。`/done` の呼び直しなど）、その PR を作ったものとする。
 * 作れなければ理由の文を返す（App の値・トークン・GitHub の答え）。assignee を渡せば、作った（開いていた）PR の担当者に足す
 */
export async function openPull(
  env: OpenPullEnv,
  deps: Deps,
  input: PullRequestInput,
  { base, assignee = null }: { base: string; assignee?: string | null },
): Promise<OpenPullResult> {
  const app = appFrom({
    idName: "GITHUB_PR_APP_ID",
    keyName: "GITHUB_PR_APP_PRIVATE_KEY",
    appId: env.GITHUB_PR_APP_ID,
    pem: prAppKey(env),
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
  const number = await madeOrOpen(made, { deps, pulls, token: minted.token, app, input, base });
  if (typeof number === "string") return { ok: false, reason: number };
  if (assignee === null) return { ok: true, number };
  // 担当者を足す（足すだけなので、何度しても同じ。人が付けた担当者は外さない）。Pull requests の書き込みで、PR にも足せる
  const url = `${app.api}/repos/${app.repository}/issues/${number}/assignees`;
  const added = await callGithub(deps.fetch, url, minted.token, {
    method: "POST",
    body: { assignees: [assignee] },
  });
  return {
    ok: true,
    number,
    assignment: { status: added.status, assigned: assigned(added.json, assignee) },
  };
}

/** 作った PR の番号か、同じブランチの開いた PR の番号。どちらも無ければ理由の文 */
async function madeOrOpen(
  made: { status: number; json: unknown },
  c: {
    deps: Deps;
    pulls: string;
    token: string;
    app: { repository: string };
    input: PullRequestInput;
    base: string;
  },
): Promise<number | string> {
  const created = createdPullNumber(made.json);
  if (created !== null) return created;
  if (made.status !== 422) return `PR を作れません（HTTP ${made.status}）`;
  const owner = c.app.repository.slice(0, c.app.repository.indexOf("/"));
  const query = new URLSearchParams({
    head: `${owner}:${c.input.head}`,
    base: c.base,
    state: "open",
  });
  const listed = await callGithub(c.deps.fetch, `${c.pulls}?${query}`, c.token, { method: "GET" });
  return (
    openPullNumber(listed.json) ??
    "PR を作れません（HTTP 422。同じブランチの開いた PR もありません）"
  );
}
