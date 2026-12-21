const API = "https://api.github.com";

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

/** fetcher はテストで偽の応答に差し替える */
export class GithubReader {
  calls = 0;
  private readonly token: string;
  private readonly repository: string;
  private readonly fetcher: typeof fetch;

  constructor(token: string, repository: string, fetcher: typeof fetch) {
    this.token = token;
    this.repository = repository;
    // this に依らない形で持つ（Workers のグローバルの fetch は、別の this で呼ぶと Illegal invocation になる）
    this.fetcher = (input, init) => fetcher(input, init);
  }

  async get(path: string): Promise<unknown> {
    return (await this.getWithLink(path)).json;
  }

  /** 答えと、次のページの URL（`Link` の `rel="next"`。無ければ null）を読む */
  async getWithLink(path: string): Promise<{ json: unknown; next: string | null }> {
    this.calls++;
    let response: Response;
    try {
      response = await this.fetcher(`${API}/repos/${this.repository}${path}`, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${this.token}`,
          "user-agent": "routines-metrics-reconcile",
          "x-github-api-version": "2022-11-28",
        },
      });
    } catch (error) {
      throw new GithubApiError(`GitHub の API に届きません: ${String(error)}`, false);
    }
    if (!response.ok) {
      const rateLimited =
        response.status === 429 ||
        (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
      await response.body?.cancel();
      throw new GithubApiError(
        `GitHub の API が ${response.status} を返しました`,
        rateLimited,
        response.status,
      );
    }
    const next = /<([^<>]+)>;\s*rel="next"/u.exec(response.headers.get("link") ?? "")?.[1] ?? null;
    return { json: await response.json(), next };
  }
}
