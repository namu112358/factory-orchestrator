import { type GithubClient, githubClient } from "./client.ts";
import type { OnRateLimit } from "./core/rate-limit.ts";
import { type ReadTokenEnv, sourcedReadToken } from "./read-token.ts";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

/** repo は、Octokit の道の `{owner}`・`{repo}` に渡す */
export type RepositoryClient = {
  client: GithubClient;
  repo: { owner: string; repo: string };
  appId?: string | undefined;
};

/** 対象のリポジトリを、読み取りのトークンで読む口。トークンか、リポジトリの名前が無ければ null */
export async function repositoryClient(
  env: ReadTokenEnv,
  fetcher: typeof fetch,
  {
    onRateLimit,
    ...options
  }: { userAgent: string; timeoutMs: number; onRateLimit?: OnRateLimit | undefined },
): Promise<RepositoryClient | null> {
  const { token, source } = await sourcedReadToken(env, fetcher);
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!token || !REPOSITORY.test(repository)) return null;
  const [owner = "", repo = ""] = repository.split("/");
  const client = githubClient({
    token,
    fetcher,
    baseUrl: env.GITHUB_API_URL,
    ...options,
    onRateLimit: onRateLimit && ((rate) => onRateLimit(rate, source)),
  });
  return { client, repo: { owner, repo }, appId: env.GITHUB_APP_ID };
}
