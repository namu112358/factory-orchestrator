import { Octokit } from "@octokit/core";
import { paginateRest } from "@octokit/plugin-paginate-rest";
import { RequestError } from "@octokit/request-error";

import { GITHUB_API_VERSION } from "./api.ts";
import { type RateLimit, rateLimitOf } from "./core/rate-limit.ts";

const GithubOctokit = Octokit.plugin(paginateRest);

export type GithubClient = InstanceType<typeof GithubOctokit>;

function watchRateLimit(
  fetcher: typeof fetch,
  onRateLimit: ((rate: RateLimit) => void) | undefined,
): typeof fetch {
  if (onRateLimit === undefined) return fetcher;
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetcher(input, init);
    const rate = rateLimitOf(response.headers);
    if (rate !== null) onRateLimit(rate);
    return response;
  };
}

/**
 * GitHub の REST を Octokit で呼ぶ口。fetcher はテストで偽の GitHub に差し替える。
 * baseUrl が無ければ api.github.com。timeoutMs を渡すと、呼ぶたびにその時間で打ち切る。onRateLimit には、応答（失敗も）ごとに、
 * このトークンの枠の残りを渡す（見出しを読めた応答だけ）
 */
export function githubClient(options: {
  token: string;
  fetcher: typeof fetch;
  userAgent: string;
  baseUrl?: string | undefined;
  timeoutMs?: number;
  onRateLimit?: ((rate: RateLimit) => void) | undefined;
}): GithubClient {
  const { timeoutMs } = options;
  const fetcher = watchRateLimit(options.fetcher, options.onRateLimit);
  const client = new GithubOctokit({
    auth: options.token,
    userAgent: options.userAgent,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    // this に依らない形で持つ（Workers のグローバルの fetch は、別の this で呼ぶと Illegal invocation になる）
    request: { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetcher(input, init) },
  });
  client.hook.before("request", (request) => {
    // Octokit は API の版の見出しを付けないので、すべての呼び出しに付ける
    request.headers["x-github-api-version"] = GITHUB_API_VERSION;
    if (timeoutMs !== undefined)
      request.request = { ...request.request, signal: AbortSignal.timeout(timeoutMs) };
  });
  return client;
}

/** 記録に出す誤り。答えがあれば status だけ、届かなければ元の誤り（Octokit は届かなかった誤りを status 500 の RequestError に包む） */
export const shownError = (error: unknown): unknown =>
  error instanceof RequestError ? (error.response?.status ?? error.cause ?? error) : error;
