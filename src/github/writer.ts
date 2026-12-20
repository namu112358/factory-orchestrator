import { GITHUB_API_VERSION } from "./api.ts";
/**
 * レビューの書き手に、このリポジトリへの書き込みの権限があるかを GitHub に聞く。
 * 受け口（src/ingest/ingest.ts の askWriter）と指揮の見直し（src/director/director.ts の isWriter）が使う。答えの読み方は core の writerFromPermission
 */
import { writerFromPermission } from "./core/github.ts";
import type { ReadEnv } from "./observe.ts";
import { readToken } from "./read-token.ts";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const DEFAULT_GITHUB_API = "https://api.github.com";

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
  const api = env.GITHUB_API_URL || DEFAULT_GITHUB_API;
  try {
    const response = await fetcher(
      `${api}/repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`,
      {
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "user-agent": "routines-metrics",
          "x-github-api-version": GITHUB_API_VERSION,
        },
      },
    );
    if (!response.ok) {
      console.warn("書き手の権限を GitHub に聞けませんでした", response.status);
      await response.body?.cancel();
      return null;
    }
    return writerFromPermission(await response.json());
  } catch (error) {
    console.warn("書き手の権限を GitHub に聞けませんでした", error);
    return null;
  }
}
