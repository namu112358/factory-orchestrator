/** 着手の前からある PR を回に任せる期限の、数え始めの時刻（ほかの場面は plan-541.test.ts） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { handover } from "../../src/director/core/handover.ts";
import { AI_DEADLINE_MS } from "../../src/flow/core/rules.ts";

const T0 = Date.UTC(2026, 11, 28, 0, 0, 0);
const MIN = 60_000;
const PR = 20;

/** 頼まれる前からある PR を持つ、終わっていない実装の回 */
const holding = (
  times: { requestedAt: number; claimedAt: number | null; aliveAt: number | null },
  now: number,
) => {
  const run = { run: 2, job: "implement", ...times, end: null, endedAt: null, madePr: null };
  const got = handover({ issue: 7, run, pr: PR, heads: [{ pr: PR, firstSeenAt: T0 }], now });
  assert.deepEqual(got.actions, []);
  assert.equal(run.end, null, "回は終えない");
  return got.holdingDue;
};

describe("着手の前からある PR を任せる期限（handover）", () => {
  it("まだ取っていない回は、頼んだ時刻から数える", () => {
    const requestedAt = T0 + MIN;
    const times = { requestedAt, claimedAt: null, aliveAt: null };
    const due = requestedAt + AI_DEADLINE_MS;
    assert.equal(holding(times, due - 1), due);
    assert.equal(holding(times, due), null);
  });

  it("生存の知らせが着手より新しければ、最後の生存から数える", () => {
    const aliveAt = T0 + 30 * MIN;
    const times = { requestedAt: T0 + MIN, claimedAt: T0 + 2 * MIN, aliveAt };
    const due = aliveAt + AI_DEADLINE_MS;
    assert.equal(holding(times, due - 1), due);
    assert.equal(holding(times, due), null);
  });
});
