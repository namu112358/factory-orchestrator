import assert from "node:assert/strict";
import { test } from "node:test";

import { parseUsageInput, usagesOf } from "../../src/dispatch/core/account-usage.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3600;
const sec = NOW / 1000;
const good = { utilization: 0.42, resetsAt: sec + HOUR };

const names = (windows: unknown) => usagesOf(windows, NOW).map((u) => u.window);
const accepts = (window: unknown, name = "five_hour") => names({ [name]: window }).length === 1;

test("正しい枠を、ミリ秒の時刻にして返す。知らない枠と項目は捨てる", () => {
  const windows = {
    five_hour: { ...good, status: "allowed" },
    seven_day: { utilization: 1, resetsAt: sec + 24 * HOUR },
    other: good,
  };
  assert.deepEqual(usagesOf(windows, NOW), [
    { window: "five_hour", utilization: 0.42, resetsAt: NOW + HOUR * 1000 },
    { window: "seven_day", utilization: 1, resetsAt: NOW + 24 * HOUR * 1000 },
  ]);
});

test("片方の枠だけ正しければ、その枠だけを返す", () => {
  assert.deepEqual(names({ five_hour: { utilization: 2 }, seven_day: good }), ["seven_day"]);
  assert.deepEqual(names({ five_hour: good }), ["five_hour"]);
});

test("割合は 0 から 1 の数だけを受ける", () => {
  for (const utilization of [0, 1]) assert.ok(accepts({ ...good, utilization }));
  for (const utilization of [-0.01, 1.01, 42, "0.4", null, undefined, Number.NaN]) {
    assert.ok(!accepts({ ...good, utilization }), String(utilization));
  }
});

test("戻る時刻は、受けた時刻より後で、枠の長さ + 1 時間までの、秒の整数だけを受ける", () => {
  const at = (resetsAt: unknown, name?: string) => accepts({ ...good, resetsAt }, name);
  assert.ok(at(sec + 1));
  assert.ok(at(sec + 6 * HOUR));
  assert.ok(at(sec + 169 * HOUR, "seven_day"));
  for (const bad of [sec, sec - 1, sec + 6 * HOUR + 1, sec + 1.5, NOW + HOUR, "1", null, undefined])
    assert.ok(!at(bad), String(bad));
  assert.ok(!at(sec + 169 * HOUR + 1, "seven_day"));
});

test("枠の並びの形が違えば、何も返さない", () => {
  for (const windows of [undefined, null, [], [good], "x", 1, {}, { five_hour: [0.4] }]) {
    assert.deepEqual(names(windows), []);
  }
});

test("issue と run が 1 以上の整数のときだけ、本文を受ける", () => {
  assert.deepEqual(parseUsageInput({ issue: 1, run: 2, windows: 3 }), {
    issue: 1,
    run: 2,
    windows: 3,
  });
  assert.ok(parseUsageInput({ issue: 1, run: 2 }));
  for (const bad of [null, [], {}, { issue: 1 }, { issue: 0, run: 1 }, { issue: 1, run: 1.5 }]) {
    assert.equal(parseUsageInput(bad), null);
  }
});
