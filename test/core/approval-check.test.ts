import assert from "node:assert/strict";
import { test } from "node:test";

import { EXPIRY_SWEEP_WINDOW_MS, expirySweepDelays } from "../../src/github/core/approval-check.ts";

const MINUTE = 60_000;
const NOW = 1_000 * MINUTE;

test("承認の期限の判定し直しは、切れた次の分の頭に届く", () => {
  assert.deepEqual(expirySweepDelays([], NOW), []);
  assert.deepEqual(expirySweepDelays([NOW + 1], NOW), [60]);
  assert.deepEqual(expirySweepDelays([NOW + 5 * MINUTE], NOW), [360], "分の頭ちょうどに切れる");
  assert.deepEqual(expirySweepDelays([NOW + MINUTE - 1], NOW + 30_500), [30], "端数は切り上げる");
});

test("同じ分に切れる承認は 1 回にまとめ、幅いっぱいでもキューの 1 回の上限に収まる", () => {
  assert.deepEqual(expirySweepDelays([NOW + 1, NOW + 2, NOW + MINUTE], NOW), [60, 120]);
  const every = Array.from({ length: EXPIRY_SWEEP_WINDOW_MS / 1000 }, (_, i) => NOW + i * 1000);
  const count = expirySweepDelays(every, NOW).length;
  assert.ok(count > 60 && count <= 100, String(count));
});
