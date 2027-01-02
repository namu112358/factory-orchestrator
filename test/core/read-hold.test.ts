/** GitHub の読みの残りの読み取り（src/github/core/rate-limit.ts）と、見直しを後に回すかの判定（src/director/core/read-hold.ts） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { APP_RECHECK_MS, readHold, recheckAt } from "../../src/director/core/read-hold.ts";
import { latestRateLimit, rateLimitOf } from "../../src/github/core/rate-limit.ts";

const NOW = Date.UTC(2026, 11, 27, 18, 32, 0);
const RESET = NOW + 20 * 60_000;
const NEXT_HOUR = Date.UTC(2026, 11, 27, 19, 0, 0);

const rate = (remaining: number, o: { limit?: number; resetAt?: number } = {}) => ({
  limit: 5000,
  remaining,
  resetAt: RESET,
  ...o,
});

describe("残りの見出しを読む", () => {
  const headers = {
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": String(RESET / 1000),
  };

  it("3 つの見出しから、上限・残り・戻る時刻（ミリ秒）を読む", () => {
    assert.deepEqual(rateLimitOf(new Headers(headers)), rate(0));
  });

  it("1 つでも無い・数でない・上限が 0 なら null", () => {
    for (const name of Object.keys(headers)) {
      const missing = new Headers(headers);
      missing.delete(name);
      assert.equal(rateLimitOf(missing), null, name);
      for (const bad of ["", "many", "-1", "1.5"])
        assert.equal(rateLimitOf(new Headers({ ...headers, [name]: bad })), null, `${name}=${bad}`);
    }
    assert.equal(rateLimitOf(new Headers({ ...headers, "x-ratelimit-limit": "0" })), null);
  });

  it("REST の枠だけを読む。GraphQL の残りは別の枠なので null", () => {
    const of = (resource: string) =>
      rateLimitOf(new Headers({ ...headers, "x-ratelimit-resource": resource }));
    assert.deepEqual(of("core"), rate(0));
    assert.equal(of("graphql"), null);
  });
});

describe("残りの控えを新しくする", () => {
  it("同じ枠の中では小さい残り、新しい枠なら多くても新しい値。前の枠の遅れた答えは捨てる", () => {
    assert.deepEqual(latestRateLimit(null, rate(9)), rate(9));
    assert.deepEqual(latestRateLimit(rate(9), rate(8)), rate(8));
    assert.deepEqual(latestRateLimit(rate(8), rate(9)), rate(8));
    const next = rate(4999, { resetAt: RESET + 3_600_000 });
    assert.deepEqual(latestRateLimit(rate(8), next), next);
    assert.deepEqual(latestRateLimit(next, rate(8)), next);
  });
});

describe("見直しを後に回すか", () => {
  const hold = (
    urgent: boolean,
    o: Partial<Parameters<typeof readHold>[1]> = {},
    now: number = NOW,
  ) => readHold(urgent, { rate: null, spent: 0, perHour: null, ...o }, now);
  const byRate = { reason: "rate-limit", until: RESET };

  it("残りが 40% を切ると急がない見直しだけ、10% を切ると急ぐ見直しも、枠が戻る時刻まで", () => {
    assert.equal(hold(false, { rate: rate(2000) }), null);
    assert.deepEqual(hold(false, { rate: rate(1999) }), byRate);
    assert.equal(hold(true, { rate: rate(1999) }), null);
    assert.equal(hold(true, { rate: rate(500) }), null);
    assert.deepEqual(hold(true, { rate: rate(499) }), byRate);
    assert.deepEqual(hold(true, { rate: rate(1249, { limit: 12_500 }) }), byRate);
  });

  it("控えが無い・枠が戻る時刻を過ぎた控えなら、残りが 0 でも通す", () => {
    for (const urgent of [true, false]) {
      assert.equal(hold(urgent), null);
      assert.equal(hold(urgent, { rate: rate(0) }, RESET), null);
      assert.deepEqual(hold(urgent, { rate: rate(0) }, RESET - 1), byRate);
    }
  });

  it("任意の上限は、置いたときだけ効く。急がないものは上限、急ぐものは 2 倍で、次の時間帯まで", () => {
    const byHour = { reason: "reads-per-hour", until: NEXT_HOUR };
    assert.equal(hold(true, { spent: 100_000 }), null);
    assert.equal(hold(false, { spent: 9, perHour: 10 }), null);
    assert.deepEqual(hold(false, { spent: 10, perHour: 10 }), byHour);
    assert.equal(hold(true, { spent: 19, perHour: 10 }), null);
    assert.deepEqual(hold(true, { spent: 20, perHour: 10 }), byHour);
    assert.deepEqual(hold(true, { spent: 20, perHour: 10, rate: rate(5000) }), byHour);
    // 毎時 0 分の直前は、すぐ後の 0 分。ちょうどは、次の 0 分
    assert.deepEqual(hold(true, { spent: 20, perHour: 10 }, NEXT_HOUR - 1), byHour);
    assert.deepEqual(hold(true, { spent: 20, perHour: 10 }, NEXT_HOUR), {
      ...byHour,
      until: NEXT_HOUR + 3_600_000,
    });
  });
});

describe("後に回した見直しを、次に確かめる時刻", () => {
  const byRate = { reason: "rate-limit", until: RESET } as const;

  it("個人のトークンに倒れて残りで止まっている間だけ、枠が戻る時刻より前に確かめ直す", () => {
    assert.equal(recheckAt(byRate, true, NOW), NOW + APP_RECHECK_MS);
    assert.equal(recheckAt(byRate, true, RESET - 1), RESET, "枠が先に戻るなら、その時刻");
    assert.equal(recheckAt(byRate, false, NOW), RESET);
    const byHour = { reason: "reads-per-hour", until: NEXT_HOUR } as const;
    assert.equal(recheckAt(byHour, true, NOW), NEXT_HOUR, "どのトークンで読んでも同じ上限");
  });
});
