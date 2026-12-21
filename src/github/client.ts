import { Octokit } from "@octokit/core";
import { paginateRest } from "@octokit/plugin-paginate-rest";

import { GITHUB_API_VERSION } from "./api.ts";

const GithubOctokit = Octokit.plugin(paginateRest);

export type GithubClient = InstanceType<typeof GithubOctokit>;

/** GitHub の REST を Octokit で呼ぶ口。fetcher はテストで偽の GitHub に差し替える */
export function githubClient(options: {
  token: string;
  fetcher: typeof fetch;
  userAgent: string;
}): GithubClient {
  const { fetcher } = options;
  const client = new GithubOctokit({
    auth: options.token,
    userAgent: options.userAgent,
    // this に依らない形で持つ（Workers のグローバルの fetch は、別の this で呼ぶと Illegal invocation になる）
    request: { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetcher(input, init) },
  });
  // Octokit は API の版の見出しを付けないので、すべての呼び出しに付ける
  client.hook.before("request", (request) => {
    request.headers["x-github-api-version"] = GITHUB_API_VERSION;
  });
  return client;
}
