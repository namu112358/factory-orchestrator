/**
 * レビューの書き手に、このリポジトリへの書き込みの権限があるかを GitHub に聞く。
 * 受け口（src/ingest/ingest.ts の askWriter）とオーケストレーターの見直し（src/director/director.ts の isWriter）が使う。答えの読み方は core の writerFromPermission
 */
import { shownError } from "./client.ts";
import { writerFromPermission } from "./core/github.ts";
import type { RateLimit } from "./core/rate-limit.ts";
import type { ReadEnv } from "./observe.ts";
import { repositoryClient } from "./repository-client.ts";

/**
 * 1 回だけ呼ぶ。トークン・リポジトリの名前が無い・届かない・timeoutMs の間に返らない・2xx でない（上限の 403・429 を含む）・
 * 答えが読めないときは null（数えない側に倒す）。
 */
export async function fetchWriter(
  env: ReadEnv,
  login: string,
  fetcher: typeof fetch,
  { timeoutMs, onRateLimit }: { timeoutMs: number; onRateLimit?: (rate: RateLimit) => void },
): Promise<boolean | null> {
  const options = { userAgent: "routines-metrics", timeoutMs, onRateLimit };
  const reader = await repositoryClient(env, fetcher, options);
  if (reader === null) return null;
  try {
    const { data } = await reader.client.request(
      "GET /repos/{owner}/{repo}/collaborators/{username}/permission",
      { ...reader.repo, username: login },
    );
    return writerFromPermission(data);
  } catch (error) {
    console.warn("書き手の権限を GitHub に聞けませんでした", shownError(error));
    return null;
  }
}
