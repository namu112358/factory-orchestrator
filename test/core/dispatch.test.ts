import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  backoffSeconds,
  classifyFireStatus,
  classifyGithubResponse,
  DEFAULT_RETRY_AFTER_SECONDS,
  fireKey,
  fireRateLimit,
  fireText,
  isFireRequest,
  isLabelSync,
  isReadyRequest,
  MAX_BACKOFF_SECONDS,
  MAX_DELAY_SECONDS,
  MAX_RATE_LIMIT_HEADERS,
  MAX_RATE_LIMIT_VALUE,
  parseFireResponse,
  rateLimitResetAt,
  readyRequestOf,
  retryAfterSeconds,
} from "../../src/dispatch/core/dispatch.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const gh = (status: number, o: Partial<Parameters<typeof classifyGithubResponse>[0]> = {}) => ({
  status,
  retryAfter: null,
  rateLimitRemaining: null,
  rateLimitReset: null,
  ...o,
});

describe("起動の依頼", () => {
  it("形を確かめ、Issue・回・仕事で 1 つの鍵にする", () => {
    assert.equal(isFireRequest({ issue: 7, run: 2, job: "implement" }), true);
    assert.equal(isFireRequest({ issue: 7, run: 2, job: "deploy" }), false);
    assert.equal(isFireRequest({ issue: 7, run: 0, job: "implement" }), false);
    assert.equal(fireKey({ issue: 7, run: 2, job: "rereview" }), "7:2:rereview");
  });

  it("/fire の本文には Issue の番号・回・リポジトリ・/claim の送り先・起動の札だけを入れる", () => {
    const text = fireText({
      issue: 7,
      run: 2,
      repository: "acme/app",
      claimUrl: "https://worker.example/claim",
      claimToken: "launch-token",
    });
    assert.deepEqual(JSON.parse(text), {
      issue: 7,
      run: 2,
      repository: "acme/app",
      claim_url: "https://worker.example/claim",
      claim_token: "launch-token",
    });
  });

  it("応答の分け方: 2xx は起動、429 は上限、5xx と 408 はやり直し、ほかは無駄", () => {
    assert.equal(classifyFireStatus(200), "fired");
    assert.equal(classifyFireStatus(429), "rate-limited");
    assert.equal(classifyFireStatus(503), "retry");
    assert.equal(classifyFireStatus(408), "retry");
    for (const s of [400, 401, 403, 404]) assert.equal(classifyFireStatus(s), "fatal");
  });

  it("応答からセッションの ID と URL を取り出す", () => {
    assert.deepEqual(
      parseFireResponse({ claude_code_session_id: "s1", claude_code_session_url: "https://x/s1" }),
      { sessionId: "s1", sessionUrl: "https://x/s1" },
    );
    assert.deepEqual(parseFireResponse(null), { sessionId: null, sessionUrl: null });
    assert.deepEqual(parseFireResponse([]), { sessionId: null, sessionUrl: null });
    assert.deepEqual(
      parseFireResponse({ claude_code_session_id: "", claude_code_session_url: 1 }),
      { sessionId: null, sessionUrl: null },
    );
  });
});

describe("待つ秒数", () => {
  it("Retry-After の秒数と日付を読み、1 秒から 24 時間に収める", () => {
    assert.equal(retryAfterSeconds("120", T), 120);
    assert.equal(retryAfterSeconds(new Date(T + 90_500).toUTCString(), T), 90);
    assert.equal(retryAfterSeconds("0", T), 1);
    assert.equal(retryAfterSeconds("200000", T), MAX_DELAY_SECONDS);
    assert.equal(retryAfterSeconds(null, T), DEFAULT_RETRY_AFTER_SECONDS);
    assert.equal(retryAfterSeconds("soon", T), DEFAULT_RETRY_AFTER_SECONDS);
    assert.equal(retryAfterSeconds("1.5", T), 2, "端数は切り上げ");
    assert.equal(
      retryAfterSeconds("-5", T),
      DEFAULT_RETRY_AFTER_SECONDS,
      "負の数は日付として読まない",
    );
    assert.equal(retryAfterSeconds("-1.5", T), DEFAULT_RETRY_AFTER_SECONDS);
    assert.equal(retryAfterSeconds("1e9", T), DEFAULT_RETRY_AFTER_SECONDS);
    assert.equal(retryAfterSeconds("99999999999999999999", T), MAX_DELAY_SECONDS);
    assert.equal(retryAfterSeconds(new Date(T - 60_000).toUTCString(), T), 1, "過ぎた日付は 1 秒");
  });

  it("失敗の後は 30 秒から倍に延ばし、15 分で止める", () => {
    assert.deepEqual([1, 2, 3, 4].map(backoffSeconds), [30, 60, 120, 240]);
    assert.equal(backoffSeconds(20), MAX_BACKOFF_SECONDS);
  });
});

describe("GitHub への写し", () => {
  it("形を確かめる（ラベルは流れのラベルだけ）", () => {
    const remove = ["state:working", "state:needs-answer", "next:refine"];
    assert.equal(isLabelSync({ issue: 7, add: ["state:needs-help"], remove, seq: 1 }), true);
    assert.equal(
      isLabelSync({ issue: 7, add: ["state:needs-help"], remove }),
      false,
      "写しの番号が無い",
    );
    assert.equal(isLabelSync({ issue: 7, add: ["state:needs-help"], remove, seq: 0 }), false);
    assert.equal(isLabelSync({ issue: 7, add: ["bug"], remove: [], seq: 1 }), false);
    assert.equal(isLabelSync({ issue: 7, add: [] }), false);
  });

  it("Ready の頼みは、担当者とレビューの欄を持つ（前の版で積んだ、欄の無い頼みも受ける）", () => {
    const sha = "a".repeat(40);
    const action = { type: "ready", issue: 7, pr: 30, sha } as const;
    assert.deepEqual(readyRequestOf(action), {
      kind: "ready",
      issue: 7,
      pr: 30,
      sha,
      owner: null,
      review: false,
    });
    const request = readyRequestOf({ ...action, owner: "someone", review: true });
    assert.deepEqual(request, {
      kind: "ready",
      issue: 7,
      pr: 30,
      sha,
      owner: "someone",
      review: true,
    });
    assert.equal(isReadyRequest(request), true);
    assert.equal(isReadyRequest({ kind: "ready", issue: 7, pr: 30, sha }), true, "前の版の頼み");
    assert.equal(isReadyRequest({ ...request, owner: "" }), false);
    assert.equal(isReadyRequest({ ...request, owner: "x".repeat(40) }), false);
  });

  it("外すときの 404 は成功に数える。付けるときの 404 は無駄", () => {
    assert.deepEqual(classifyGithubResponse(gh(404), true, 1, T), { kind: "ok" });
    assert.deepEqual(classifyGithubResponse(gh(404), false, 1, T), { kind: "fatal" });
    assert.deepEqual(classifyGithubResponse(gh(422), false, 1, T), { kind: "fatal" });
  });

  it("上限は Retry-After か上限が戻る時刻まで待ち、5xx は間を空けてやり直す", () => {
    assert.deepEqual(classifyGithubResponse(gh(429, { retryAfter: "30" }), false, 1, T), {
      kind: "retry",
      delaySeconds: 30,
    });
    const reset = String(T / 1000 + 600);
    assert.deepEqual(
      classifyGithubResponse(
        gh(403, { rateLimitRemaining: "0", rateLimitReset: reset }),
        false,
        1,
        T,
      ),
      { kind: "retry", delaySeconds: 600 },
    );
    assert.deepEqual(classifyGithubResponse(gh(403), false, 1, T), { kind: "fatal" });
    assert.deepEqual(
      classifyGithubResponse(gh(403, { retryAfter: "90" }), false, 1, T),
      { kind: "retry", delaySeconds: 90 },
      "2 つめの上限（Retry-After 付きの 403）も待つ",
    );
    assert.deepEqual(classifyGithubResponse(gh(502), false, 3, T), {
      kind: "retry",
      delaySeconds: 120,
    });
  });

  it("上限なのに、Retry-After も戻る時刻も無い（読めない）ときは、既定の秒数だけ待つ", () => {
    const byDefault = { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS };
    assert.deepEqual(classifyGithubResponse(gh(429), false, 1, T), byDefault);
    assert.deepEqual(
      classifyGithubResponse(gh(403, { rateLimitRemaining: "0" }), false, 1, T),
      byDefault,
    );
    assert.deepEqual(
      classifyGithubResponse(gh(429, { rateLimitReset: "soon" }), false, 1, T),
      byDefault,
    );
  });
});

describe("/fire の答えの上限のヘッダー（Issue #186）", () => {
  const parse = (json: string | null) => (json === null ? null : (JSON.parse(json) as unknown));

  it("許可リストに合う名前だけを、小文字の名前で JSON に残す", () => {
    const r = fireRateLimit(
      [
        ["Retry-After", "30"],
        ["anthropic-ratelimit-requests-limit", "50"],
        ["X-RateLimit-Limit", "100"],
        ["ratelimit-policy", "100;w=3600"],
        ["authorization", "Bearer secret-token"],
        ["set-cookie", "session=abc"],
        ["location", "https://fire.invalid/v1/claude_code/routines/trig_x/fire"],
        ["content-type", "application/json"],
        ["x-request-id", "req_1"],
        ["my-ratelimit-remaining", "3"],
      ],
      T,
    );
    assert.deepEqual(parse(r.headers), {
      "retry-after": "30",
      "anthropic-ratelimit-requests-limit": "50",
      "x-ratelimit-limit": "100",
      "ratelimit-policy": "100;w=3600",
    });
    assert.equal(r.headers?.includes("secret-token"), false);
    assert.equal(r.headers?.includes("fire.invalid"), false);
    assert.equal(r.remaining, null);
    assert.equal(r.resetAt, null);
  });

  it("合うヘッダーが 1 つも無ければ、3 つとも null", () => {
    assert.deepEqual(fireRateLimit([], T), { headers: null, remaining: null, resetAt: null });
    assert.deepEqual(
      fireRateLimit(
        [
          ["authorization", "Bearer secret"],
          ["set-cookie", "a=b"],
          ["content-type", "application/json"],
        ],
        T,
      ),
      { headers: null, remaining: null, resetAt: null },
    );
  });

  it("残りの回数は、anthropic → x- → 頭なしの順で、最初に整数として読めたもの", () => {
    const remaining = (pairs: [string, string][]) => fireRateLimit(pairs, T).remaining;
    assert.equal(
      remaining([
        ["ratelimit-remaining", "9"],
        ["x-ratelimit-remaining", "8"],
        ["anthropic-ratelimit-requests-remaining", "7"],
      ]),
      7,
    );
    assert.equal(
      remaining([
        ["ratelimit-remaining", "9"],
        ["anthropic-ratelimit-requests-remaining", "many"],
        ["x-ratelimit-remaining", " 8 "],
      ]),
      8,
    );
    assert.equal(remaining([["ratelimit-remaining", "0"]]), 0);
    assert.equal(remaining([["ratelimit-remaining", "-1"]]), null);
    assert.equal(remaining([["ratelimit-remaining", "1.5"]]), null);
    assert.equal(remaining([["anthropic-ratelimit-tokens-remaining", "1000"]]), null);
  });

  it("上限が戻る時刻: RFC 3339・エポックのミリ秒・エポックの秒・今からの秒を読み、読めない値は null", () => {
    assert.equal(rateLimitResetAt("2026-12-15T02:00:00Z", T), Date.UTC(2026, 11, 15, 2, 0, 0));
    assert.equal(
      rateLimitResetAt("2026-12-15T11:00:00.500+09:00", T),
      Date.UTC(2026, 11, 15, 2, 0, 0, 500),
    );
    assert.equal(rateLimitResetAt("1765764000000", T), 1_765_764_000_000);
    assert.equal(rateLimitResetAt("1765764000", T), 1_765_764_000_000);
    assert.equal(rateLimitResetAt("60", T), T + 60_000);
    assert.equal(rateLimitResetAt("0", T), T);
    assert.equal(rateLimitResetAt("999999999", T), T + 999_999_999_000);
    assert.equal(rateLimitResetAt("1000000000", T), 1_000_000_000_000);
    for (const bad of ["", "soon", "-5", "1.5", "Wed, 21 Oct 2026 07:28:00 GMT", "2026-12-15"]) {
      assert.equal(rateLimitResetAt(bad, T), null, bad);
    }
  });

  it("戻る時刻は anthropic → x- → 頭なしの順で、最初に読めたもの", () => {
    const resetAt = (pairs: [string, string][]) => fireRateLimit(pairs, T).resetAt;
    assert.equal(
      resetAt([
        ["ratelimit-reset", "30"],
        ["x-ratelimit-reset", "1765764000"],
        ["anthropic-ratelimit-requests-reset", "2026-12-15T02:00:00Z"],
      ]),
      Date.UTC(2026, 11, 15, 2, 0, 0),
    );
    assert.equal(
      resetAt([
        ["anthropic-ratelimit-requests-reset", "later"],
        ["ratelimit-reset", "30"],
      ]),
      T + 30_000,
    );
    assert.equal(resetAt([["x-ratelimit-reset", "bad"]]), null);
  });

  it("値は 200 文字で切り、残すのは 20 個まで（数の列は切る前の並びからも読む）", () => {
    const long = "a".repeat(MAX_RATE_LIMIT_VALUE + 50);
    const many: [string, string][] = Array.from({ length: MAX_RATE_LIMIT_HEADERS + 5 }, (_, i) => [
      `x-ratelimit-extra-${String(i).padStart(2, "0")}`,
      i === 0 ? long : String(i),
    ]);
    many.push(["ratelimit-remaining", "4"]);
    const r = fireRateLimit(many, T);
    const kept = parse(r.headers) as Record<string, string>;
    assert.equal(Object.keys(kept).length, MAX_RATE_LIMIT_HEADERS);
    assert.equal(kept["x-ratelimit-extra-00"], "a".repeat(MAX_RATE_LIMIT_VALUE));
    assert.equal(kept["x-ratelimit-extra-19"], "19");
    assert.equal(kept["x-ratelimit-extra-20"], undefined);
    assert.equal(kept["ratelimit-remaining"], undefined);
    assert.equal(r.remaining, 4);
  });

  it("同じ名前が 2 回あれば、先のものを使う（大文字と小文字は同じ名前）", () => {
    const r = fireRateLimit(
      [
        ["X-RateLimit-Remaining", "5"],
        ["x-ratelimit-remaining", "6"],
      ],
      T,
    );
    assert.deepEqual(parse(r.headers), { "x-ratelimit-remaining": "5" });
    assert.equal(r.remaining, 5);
  });
});
