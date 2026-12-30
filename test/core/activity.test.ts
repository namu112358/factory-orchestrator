/**
 * 管理画面の「自動化の成績」の、期間の切り方とまとめ方（src/console/core/activity.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { activityOf, parseHours, spanOf } from "../../src/console/core/activity.ts";

const HOUR = 3_600_000;

describe("期間", () => {
  it("決めた 3 つの長さだけを読む", () => {
    assert.deepEqual(["6", "24", "168"].map(parseHours), [6, 24, 168]);
    for (const asked of [null, "", "0", "7", "06", "6.0", " 6", "-24", "1e2"]) {
      assert.equal(parseHours(asked), null, String(asked));
    }
  });

  it("前の期間と今の期間を、同じ幅の 12 ずつに切る", () => {
    for (const hours of [6, 24, 168]) {
      const now = 1_800_000_000_000;
      const { start, step, end } = spanOf(hours, now);
      assert.equal(end, now);
      assert.equal(start + 12 * step, now - hours * HOUR);
      assert.equal(start + 24 * step, now);
    }
  });
});

describe("まとめ", () => {
  it("12 個めからを今の期間に数え、行の無い区切りは 0 にする", () => {
    const { fires } = activityOf(
      [
        { part: 0, fired: 1 },
        { part: 11, fired: 2 },
        { part: 12, fired: 3 },
        { part: 23, fired: 4 },
      ],
      [],
    );
    assert.deepEqual(fires, {
      current: 7,
      previous: 3,
      trend: [3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4],
    });
  });

  it("率に分子と分母を添え、マージが無い期間は 0% でなく null にする", () => {
    const { auto_merges, auto_merge_rate, unattended_rate } = activityOf(
      [],
      [
        { part: 12, merged: 3, auto: 2, unattended: 0 },
        { part: 13, merged: 1, auto: 1, unattended: 1 },
      ],
    );
    assert.equal(auto_merges.current, 3);
    assert.deepEqual(auto_merge_rate, {
      current: { rate: 0.75, count: 3, total: 4 },
      previous: { rate: null, count: 0, total: 0 },
    });
    assert.deepEqual(unattended_rate.current, { rate: 0.25, count: 1, total: 4 });
  });

  it("マージがあって自動が無い期間は、0% にする", () => {
    const { auto_merge_rate } = activityOf([], [{ part: 0, merged: 2, auto: 0, unattended: 0 }]);
    assert.deepEqual(auto_merge_rate.previous, { rate: 0, count: 0, total: 2 });
  });
});
