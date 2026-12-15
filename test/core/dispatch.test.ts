import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  backoffSeconds,
  classifyFireStatus,
  classifyGithubResponse,
  DEFAULT_RETRY_AFTER_SECONDS,
  fireKey,
  fireText,
  isFireRequest,
  isLabelSync,
  MAX_BACKOFF_SECONDS,
  MAX_DELAY_SECONDS,
  parseFireResponse,
  retryAfterSeconds,
} from "../../src/core/dispatch.ts";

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

  it("/fire の本文には Issue の番号・回・/claim の送り先だけを入れる", () => {
    const text = fireText(7, 2, "https://worker.example/claim");
    assert.deepEqual(JSON.parse(text), {
      issue: 7,
      run: 2,
      claim_url: "https://worker.example/claim",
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
  it("形を確かめる（ラベルは status:* の 4 つだけ）", () => {
    const remove = [
      "status:ready",
      "status:in-progress",
      "needs:answer",
      "refine",
      "refine:auto",
      "status:blocked-question",
      "status:needs-human",
    ];
    assert.equal(isLabelSync({ issue: 7, add: ["needs:help"], remove, seq: 1 }), true);
    assert.equal(isLabelSync({ issue: 7, add: ["needs:help"], remove }), false, "写しの番号が無い");
    assert.equal(isLabelSync({ issue: 7, add: ["needs:help"], remove, seq: 0 }), false);
    assert.equal(isLabelSync({ issue: 7, add: ["bug"], remove: [], seq: 1 }), false);
    assert.equal(isLabelSync({ issue: 7, add: [] }), false);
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
});
