import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { pairable, pairModeOn } from "../../src/flow/core/pair-mode.ts";
import { JOBS } from "../../src/flow/core/types.ts";

describe("2 体で実装する設定", () => {
  it("入と読むのは on だけ。行が無い・知らない値は切", () => {
    assert.equal(pairModeOn({ mode: "on" }), true);
    for (const row of [null, ...["off", "ON", "true", "", null, 1].map((mode) => ({ mode }))]) {
      assert.equal(pairModeOn(row), false, JSON.stringify(row));
    }
  });

  it("2 体で進めうるのは implement だけ", () => {
    assert.deepEqual(JOBS.filter(pairable), ["implement"]);
  });
});
