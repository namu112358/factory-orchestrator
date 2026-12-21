/**
 * `/done` の pull_request から、PR を作る App（GITHUB_PR_APP_ID と、その秘密鍵。core/open-pull.ts の prAppKey）で係の draft の PR を作る。
 * トークンは呼ぶたびに、Pull requests の書き込みだけに絞って作る（PR を作るのは 1 回の実装で 1 回なので、控えない）。
 */
import { accessTokenRequest } from "../github/core/app-token.ts";
import { answerOf, appClient, appFrom, mintAppToken } from "../github/read-token.ts";
import {
  createdPullNumber,
  OPEN_PULL_PERMISSIONS,
  openPullBody,
  openPullNumber,
  prAppKey,
  type PrAppEnv,
  type PullRequestInput,
} from "./core/open-pull.ts";
import type { Deps } from "./deps.ts";

export type OpenPullEnv = PrAppEnv & { GITHUB_API_URL?: string };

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
  const client = appClient(app, deps.fetch, minted.token);
  const [owner = "", repo = ""] = app.repository.split("/");
  const made = await answerOf(() =>
    client.request("POST /repos/{owner}/{repo}/pulls", {
      owner,
      repo,
      ...openPullBody(input, base),
    }),
  );
  const created = createdPullNumber(made.json);
  if (created !== null) return { ok: true, number: created };
  if (made.status !== 422) return { ok: false, reason: `PR を作れません（HTTP ${made.status}）` };
  const listed = await answerOf(() =>
    client.request("GET /repos/{owner}/{repo}/pulls", {
      owner,
      repo,
      head: `${owner}:${input.head}`,
      base,
      state: "open",
    }),
  );
  const found = openPullNumber(listed.json);
  return found === null
    ? { ok: false, reason: "PR を作れません（HTTP 422。同じブランチの開いた PR もありません）" }
    : { ok: true, number: found };
}
