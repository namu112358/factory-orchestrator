import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { byCodeUnit } from "../../src/flow/core/order.ts";

describe("byCodeUnit", () => {
  it("UTF-16 の符号単位の順（比較関数を渡さない sort と同じ順）に並べる", () => {
    // 大文字・記号・数字・合成済みの文字・結合文字・サロゲートペアを混ぜる
    const words = ["b", "B", "a", "_x", "10", "2", "é", "e\u0301", "Δ", "😀", "", "a"];
    assert.deepEqual(words.toSorted(byCodeUnit), [
      "",
      "10",
      "2",
      "B",
      "_x",
      "a",
      "a",
      "b",
      "e\u0301",
      "é",
      "Δ",
      "😀",
    ]);
  });

  it("等しいときは 0、前なら負、後なら正を返す", () => {
    assert.equal(byCodeUnit("a", "a"), 0);
    assert.equal(byCodeUnit("A", "a"), -1);
    assert.equal(byCodeUnit("a", "A"), 1);
  });
});
