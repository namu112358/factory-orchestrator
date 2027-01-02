import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isTotalsHour, totalsUntil } from "../../src/reconcile/core/check-totals.ts";

describe("CI の時間の合計", () => {
  it("境目は 30 日前", () => {
    const now = Date.parse("2027-01-31T00:00:05.000Z");
    assert.equal(new Date(totalsUntil(now)).toISOString(), "2027-01-01T00:00:05.000Z");
  });

  it("流すのは UTC の 0 時の回だけ", () => {
    const hours = Array.from({ length: 24 }, (_, h) => Date.UTC(2027, 0, 31, h, 0, 5));
    assert.deepEqual(
      hours.filter(isTotalsHour).map((t) => new Date(t).getUTCHours()),
      [0],
    );
  });
});
