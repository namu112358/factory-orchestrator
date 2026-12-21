import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { byCodeUnit } from "../../src/flow/core/order.ts";

describe("byCodeUnit", () => {
  it("比較関数を渡さない sort と同じ順に並べる", () => {
    // 大文字・記号・数字・合成済みの文字・結合文字・サロゲートペアを混ぜる
    const words = ["b", "B", "a", "_x", "10", "2", "é", "e\u0301", "Δ", "😀", "", "a"];
    assert.deepEqual(words.toSorted(byCodeUnit), words.toSorted());
  });

  it("等しいときは 0、前なら負、後なら正を返す", () => {
    assert.equal(byCodeUnit("a", "a"), 0);
    assert.equal(byCodeUnit("A", "a"), -1);
    assert.equal(byCodeUnit("a", "A"), 1);
  });
});
