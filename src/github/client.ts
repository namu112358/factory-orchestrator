import { Octokit } from "@octokit/core";
import { paginateRest } from "@octokit/plugin-paginate-rest";
import { RequestError } from "@octokit/request-error";

import { GITHUB_API_VERSION } from "./api.ts";

const GithubOctokit = Octokit.plugin(paginateRest);

export type GithubClient = InstanceType<typeof GithubOctokit>;

/**
 * GitHub の REST を Octokit で呼ぶ口。fetcher はテストで偽の GitHub に差し替える。
 * baseUrl が無ければ api.github.com。timeoutMs を渡すと、呼ぶたびにその時間で打ち切る
 */
export function githubClient(options: {
  token: string;
  fetcher: typeof fetch;
  userAgent: string;
  baseUrl?: string | undefined;
  timeoutMs?: number;
}): GithubClient {
  const { fetcher, timeoutMs } = options;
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
