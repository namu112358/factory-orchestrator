/** 第三者役の判定の見直しの、週の区切り */
import assert from "node:assert/strict";
import { it } from "node:test";

import { lastWeek } from "../../src/dispatch/core/thread-review.ts";

it("前の週は、日本時間の月曜の 0 時で区切る", () => {
  const week = {
    from: Date.parse("2026-12-21T00:00:00+09:00"),
    until: Date.parse("2026-12-28T00:00:00+09:00"),
  };
  for (const now of ["2026-12-28T00:00:00+09:00", "2027-01-03T23:59:59+09:00"])
    assert.deepEqual(lastWeek(Date.parse(now)), week);
  assert.equal(lastWeek(Date.parse("2026-12-27T23:59:59+09:00")).until, week.from);
});
