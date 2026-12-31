/** 付いたチェックの判定を、commit ごとにまとめる間。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CheckWindows } from "../../src/director/core/check-windows.ts";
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
