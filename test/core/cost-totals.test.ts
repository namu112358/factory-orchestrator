import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { nextTotalsUntil } from "../../src/reconcile/core/cost-totals.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TODAY = Date.UTC(2031, 2, 10);
const LIMIT = TODAY - 30 * DAY;

describe("合計の境目を次にどこへ進めるか（nextTotalsUntil）", () => {
  it("受けた日の 1 日分だけ進める。前の境目が 0 でも、記録の無い日は飛ばす", () => {
    const day = LIMIT - 5 * DAY;
    assert.equal(nextTotalsUntil(0, day + 7 * HOUR, TODAY), day + DAY);
    assert.equal(nextTotalsUntil(day, day, TODAY), day + DAY);
  });

  it("30 日前の日の頭より先へは、その日のどの時刻に流しても進めない", () => {
    for (const now of [TODAY, TODAY + DAY - 1]) {
      assert.equal(nextTotalsUntil(LIMIT - DAY, LIMIT - DAY, now), LIMIT);
      assert.equal(nextTotalsUntil(LIMIT, LIMIT, now), null);
      assert.equal(nextTotalsUntil(0, LIMIT + 3 * DAY, now), LIMIT);
    }
  });

  it("別の Worker の時計が進んでいて境目が先にあっても、戻さない", () => {
    assert.equal(nextTotalsUntil(LIMIT + DAY, LIMIT + DAY, TODAY), null);
  });

  it("次の日になったら、もう 1 日分進める", () => {
    assert.equal(nextTotalsUntil(LIMIT, LIMIT, TODAY + DAY), LIMIT + DAY);
  });

  it("記録が 1 件も無ければ、入れてよい所の終わりまで進める", () => {
    assert.equal(nextTotalsUntil(0, null, TODAY), LIMIT);
  });
});
