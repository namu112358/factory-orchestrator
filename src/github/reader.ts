import { RequestError } from "@octokit/request-error";

import { type GithubClient, githubClient } from "./client.ts";

/** これを投げたら、その回を諦める */
export class GithubApiError extends Error {
  readonly rateLimited: boolean;
  /** GitHub が返した status（届かなかった・答えの形が合わないときは null） */
  readonly status: number | null;

  constructor(message: string, rateLimited: boolean, status: number | null = null) {
    super(message);
    this.rateLimited = rateLimited;
    this.status = status;
  }
}

export type RunStatus = "ok" | "skipped" | "failed" | "rate-limited";

/** Octokit の誤りを GithubApiError に読み替える。GitHub の答えの本文は文に入れない */
function apiErrorOf(error: unknown): GithubApiError {
  // Octokit は、届かなかったときも status 500 の RequestError にする。答えが無ければ届かなかったと見る
  const response = error instanceof RequestError ? error.response : undefined;
  if (response === undefined)
    return new GithubApiError(`GitHub の API に届きません: ${String(error)}`, false);
  const rateLimited =
    response.status === 429 ||
    (response.status === 403 && response.headers["x-ratelimit-remaining"] === "0");
  return new GithubApiError(
    `GitHub の API が ${response.status} を返しました`,
    rateLimited,
    response.status,
  );
}

/** 読む呼び出しは、どれも数えて、失敗は GithubApiError で投げる。fetcher はテストで偽の応答に差し替える */
export class GithubReader {
  calls = 0;
  /** Octokit の道の `{owner}`・`{repo}` に渡す */
  readonly repository: { owner: string; repo: string };
  readonly client: GithubClient;

  constructor(token: string, repository: string, fetcher: typeof fetch) {
    const [owner = "", repo = ""] = repository.split("/");
    this.repository = { owner, repo };
    this.client = githubClient({ token, fetcher, userAgent: "routines-metrics-reconcile" });
    this.client.hook.wrap("request", async (request, options) => {
      this.calls++;
      try {
        return await request(options);
      } catch (error) {
        throw apiErrorOf(error);
      }
    });
  }
}
