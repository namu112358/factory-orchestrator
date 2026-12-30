import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { leavesQueue } from "../../src/director/core/unreadable.ts";

const MAX = 3;
const gone = {
  outcome: "not-found",
  attempts: 1,
  turn: "waiting",
  marked: false,
  readOk: true,
} as const;

describe("読めない待ちを、枠の候補から外すか", () => {
  it("見つからなければ 1 回目、誤りなら読み直しを使い切ったときに外す", () => {
    assert.equal(leavesQueue(gone, MAX), true);
    const failed = [1, 2, 3].map((attempts) =>
      leavesQueue({ ...gone, outcome: "failed", attempts }, MAX),
    );
    assert.deepEqual(failed, [false, false, true]);
  });

  it("読みの上限・設定が無い・読めたときは、何回目でも外さない", () => {
    for (const outcome of ["rate-limited", "skipped", "ok"] as const)
      assert.equal(leavesQueue({ ...gone, outcome, attempts: MAX }, MAX), false, outcome);
  });

  it("待ちでない・台帳に無い・もう外してあるなら外さない", () => {
    for (const turn of ["ai", "outside", "human", "done", null] as const)
      assert.equal(leavesQueue({ ...gone, turn }, MAX), false, String(turn));
    assert.equal(leavesQueue({ ...gone, marked: true }, MAX), false);
  });

  it("最後に外した後に、どの Issue も読めていなければ外さない", () => {
    assert.equal(leavesQueue({ ...gone, readOk: false }, MAX), false);
    assert.equal(
      leavesQueue({ ...gone, outcome: "failed", attempts: MAX, readOk: false }, MAX),
      false,
    );
  });
});
