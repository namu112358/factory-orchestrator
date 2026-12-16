import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseClaimInput, parseDoneInput } from "../../src/core/run.ts";

describe("本文の確かめ", () => {
  it("/claim は Issue と回が 1 以上の整数のときだけ受ける", () => {
    assert.deepEqual(parseClaimInput({ issue: 7, run: 2 }), { issue: 7, run: 2 });
    for (const bad of [null, [], {}, { issue: 7 }, { issue: 0, run: 1 }, { issue: 7, run: 1.5 }]) {
      assert.equal(parseClaimInput(bad), null, JSON.stringify(bad));
    }
  });

  it("/done は終わり方が 3 つのどれかのときだけ受ける", () => {
    assert.deepEqual(parseDoneInput({ issue: 7, run: 2, outcome: "blocked" }), {
      issue: 7,
      run: 2,
      outcome: "blocked",
    });
    assert.equal(parseDoneInput({ issue: 7, run: 2, outcome: "merged" }), null);
    assert.equal(parseDoneInput({ issue: 7, run: 2 }), null);
  });
});

describe("終わりを受ける（finishRun）", () => {});
