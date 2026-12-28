/**
 * 偽の `/fire`（Routine の起動）。テストと、後の壊す試験で使い回す。外へは出ない。
 *
 * - `fetch` を受け手（`handleFireBatch` の deps.fetch）に渡すと、本物の代わりに答える。
 * - `handle(request)` は Request を受けて Response を返すので、そのまま偽の Worker の fetch にもできる
 *   （壊す試験で `ROUTINE_FIRE_URL` をその Worker に向ける）。
 *
 * 答え方（mode）は途中で切り替えられる:
 * - "ok": 200 と、セッションの ID・URL を返す
 * - "rate-limited": いつも 429 と Retry-After（retryAfterSeconds 秒）を返す
 * - "rate-limited-once": 1 回めだけ 429 と Retry-After を返し、2 回めから 200
 * - "server-error": いつも 503
 * - "network-error": 通信の失敗（例外を投げる）
 * - "not-found": いつも 404（やり直しても無駄な答え）
 * - "started-server-error": セッションは起動したのに 503 を返す（起動したかが分からない失敗）
 *
 * headers を置くと、どの答え（200・429・503・404）にも、そのヘッダーを足して返す（上限のヘッダー）。
 */
export type FakeFireMode =
  | "ok"
  | "rate-limited"
  | "rate-limited-once"
  | "server-error"
  | "network-error"
  | "not-found"
  | "started-server-error";

export type FakeFireCall = {
  url: string;
  authorization: string | null;
  version: string | null;
  beta: string | null;
  body: unknown;
};

export class FakeFire {
  mode: FakeFireMode;
  retryAfterSeconds: number;
  /** 置くと、この値でない Bearer のトークンには 401 を返す */
  expectedToken: string | null;
  headers: Record<string, string>;
  readonly calls: FakeFireCall[] = [];
  private sessions = 0;
  private limitedOnce = false;

  constructor(
    mode: FakeFireMode = "ok",
    options: {
      retryAfterSeconds?: number;
      expectedToken?: string;
      headers?: Record<string, string>;
    } = {},
  ) {
    this.mode = mode;
    this.retryAfterSeconds = options.retryAfterSeconds ?? 120;
    this.expectedToken = options.expectedToken ?? null;
    this.headers = options.headers ?? {};
  }

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    this.handle(new Request(input, init));

  /** 200 を返した数 */
  get fired(): number {
    return this.sessions;
  }

  async handle(request: Request): Promise<Response> {
    const text = await request.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // JSON でなければ文字のまま残す
    }
    this.calls.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
      version: request.headers.get("anthropic-version"),
      beta: request.headers.get("anthropic-beta"),
      body,
    });
    if (this.mode === "network-error") throw new TypeError("偽の通信の失敗");
    if (this.expectedToken !== null) {
      if (request.headers.get("authorization") !== `Bearer ${this.expectedToken}`) {
        return Response.json({ type: "error" }, { status: 401 });
      }
    }
    return this.reply();
  }

  /** 控えとトークンの確かめを通った後の、mode ごとの答え */
  private reply(): Response {
    const headers = this.headers;
    if (this.mode === "server-error")
      return Response.json({ type: "error" }, { status: 503, headers });
    if (this.mode === "not-found")
      return Response.json({ type: "error" }, { status: 404, headers });
    if (this.mode === "started-server-error") {
      ++this.sessions;
      return Response.json({ type: "error" }, { status: 503, headers });
    }
    const limited =
      this.mode === "rate-limited" || (this.mode === "rate-limited-once" && !this.limitedOnce);
    if (limited) {
      this.limitedOnce = true;
      return Response.json(
        { type: "error", error: { type: "rate_limit_error" } },
        { status: 429, headers: { ...headers, "retry-after": String(this.retryAfterSeconds) } },
      );
    }
    const n = ++this.sessions;
    return Response.json(
      {
        type: "routine_fire",
        claude_code_session_id: `session_fake_${n}`,
        claude_code_session_url: `https://claude.invalid/code/session_fake_${n}`,
      },
      { headers },
    );
  }
}
