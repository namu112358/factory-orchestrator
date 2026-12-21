/**
 * レビューの書き手に、このリポジトリへの書き込みの権限があるかを GitHub に聞く。
 * 受け口（src/ingest/ingest.ts の askWriter）と指揮の見直し（src/director/director.ts の isWriter）が使う。答えの読み方は core の writerFromPermission
 */
import { RequestError } from "@octokit/request-error";

import { githubClient } from "./client.ts";
import { writerFromPermission } from "./core/github.ts";
import type { ReadEnv } from "./observe.ts";
import { readToken } from "./read-token.ts";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

/**
 * 1 回だけ呼ぶ。トークン・リポジトリの名前が無い・届かない・timeoutMs の間に返らない・2xx でない（上限の 403・429 を含む）・
 * 答えが読めないときは null（数えない側に倒す）。
 */
export async function fetchWriter(
  env: ReadEnv,
  login: string,
  fetcher: typeof fetch,
  timeoutMs: number,
): Promise<boolean | null> {
  const token = await readToken(env, fetcher);
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!token || !REPOSITORY.test(repository)) return null;
  const [owner = "", repo = ""] = repository.split("/");
  const client = githubClient({
    token,
    fetcher,
    userAgent: "routines-metrics",
    baseUrl: env.GITHUB_API_URL,
    timeoutMs,
  });
  try {
    const { data } = await client.request(
      "GET /repos/{owner}/{repo}/collaborators/{username}/permission",
      { owner, repo, username: login },
    );
    return writerFromPermission(data);
  } catch (error) {
    // 答えがあれば status だけを、届かなければ元の誤りを出す（Octokit は届かなかった誤りを status 500 の RequestError に包む）
    const shown =
      error instanceof RequestError ? (error.response?.status ?? error.cause ?? error) : error;
    console.warn("書き手の権限を GitHub に聞けませんでした", shown);
    return null;
  }
}
