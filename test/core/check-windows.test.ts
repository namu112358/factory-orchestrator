/** 付いたチェックの判定を、commit ごとにまとめる間。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  askDelaySeconds,
  CheckWindows,
  nextUnaskedAt,
  retryUnasked,
  withUnasked,
} from "../../src/director/core/check-windows.ts";
import { CHECKS_PASSED_DELAY_SECONDS } from "../../src/github/core/checks-passed.ts";

const T = 1_000_000;
const SECOND = 1000;

describe("付いたチェックの判定をまとめる間", () => {
  it("同じ commit は、まとめている間は 1 回だけ頼み、ほかの commit は分ける", () => {
    const windows = new CheckWindows();
    assert.equal(windows.open("a", T), true);
    assert.equal(windows.open("a", T + 1), false);
    assert.equal(windows.open("b", T + 2), true);
    assert.equal(windows.open("a", T + 54 * SECOND), false);
  });

  it("判定より前に閉じ、閉じた後の出来事は、もう 1 回頼む", () => {
    const windows = new CheckWindows();
    windows.open("a", T);
    const closed = T + 55 * SECOND;
    assert.ok(closed < T + CHECKS_PASSED_DELAY_SECONDS * SECOND);
    assert.equal(windows.open("a", closed), true);
    assert.equal(windows.open("a", closed + 1), false);
  });

  it("頼みを積めなければ閉じ、次の出来事でまた頼む。ほかの commit は閉じない", () => {
    const windows = new CheckWindows();
    windows.open("a", T);
    windows.open("b", T);
    windows.close("a");
    assert.equal(windows.open("a", T + 1), true);
    assert.equal(windows.open("b", T + 1), false);
  });
});

describe("積めなかった頼みの積み直し", () => {
  const MINUTE = 60 * SECOND;

  it("60 秒後に積み直し、積めなければ、また 60 秒空ける。時刻の来ていない commit は待たせる", () => {
    const held = withUnasked(withUnasked([], "a", T), "b", T + SECOND);
    assert.equal(nextUnaskedAt(held), T + MINUTE);
    assert.deepEqual(retryUnasked(held, T + MINUTE - 1), { due: [], next: held });
    const { due, next } = retryUnasked(held, T + MINUTE);
    assert.deepEqual(due, [{ sha: "a", since: T, last: T, at: T + 2 * MINUTE }]);
    assert.deepEqual(next, [
      ...due,
      { sha: "b", since: T + SECOND, last: T + SECOND, at: T + SECOND + MINUTE },
    ]);
  });

  it("アラームが遅れて鳴っても積み直し、次は鳴った時刻から 60 秒空ける。やめる時も過ぎていれば忘れる", () => {
    const held = withUnasked([], "a", T);
    const late = T + 2 * MINUTE;
    const moved = { sha: "a", since: T, last: T, at: late + MINUTE };
    assert.deepEqual(retryUnasked(held, late), { due: [moved], next: [moved] });
    assert.equal(askDelaySeconds(moved, late), 0);
    assert.deepEqual(retryUnasked(held, T + 61 * MINUTE), { due: [], next: [] });
  });

  it("T と T+59 秒に同じ commit で積めなければ、T+60 秒に、最後の出来事から 60 秒後に判定するよう遅らせて積む。やめる時は T から 1 時間のまま", () => {
    const last = T + 59 * SECOND;
    const held = withUnasked(withUnasked(withUnasked([], "a", T), "b", T), "a", last);
    assert.equal(nextUnaskedAt(held), T + MINUTE);
    const { due } = retryUnasked(held, T + MINUTE);
    assert.deepEqual(
      due.map((u) => [u.sha, askDelaySeconds(u, T + MINUTE)]),
      [
        ["a", CHECKS_PASSED_DELAY_SECONDS - 1],
        ["b", 0],
      ],
    );
    assert.deepEqual(retryUnasked(held, T + 60 * MINUTE), { due: [], next: [] });
  });

  it("遅らせる秒数は切り上げ、待つ間より早く判定しない", () => {
    const [u] = withUnasked([], "a", T);
    assert.ok(u);
    assert.equal(askDelaySeconds(u, T + 59 * SECOND + 1), 1);
    assert.equal(askDelaySeconds(u, T + MINUTE), 0);
  });

  it("最初に積めなかった時から 1 時間でやめる。その後の出来事は、数え直す", () => {
    const held = withUnasked([], "a", T);
    assert.equal(retryUnasked(held, T + 60 * MINUTE - 1).due.length, 1);
    assert.deepEqual(retryUnasked(held, T + 60 * MINUTE), { due: [], next: [] });
    assert.equal(nextUnaskedAt([]), null);
    const again = T + 60 * MINUTE;
    assert.deepEqual(withUnasked(held, "a", again), withUnasked([], "a", again));
  });
});
