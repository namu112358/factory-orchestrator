import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MAX_PAIR_MINUTES } from "../../src/dispatch/core/pair.ts";
import { parseDoneInput } from "../../src/dispatch/core/run.ts";

const done = { issue: 7, run: 2, outcome: "pr-created" } as const;
const parsed = (pair: unknown) => parseDoneInput({ ...done, pair });

describe("2 体で実装した回の結果（pair）", () => {
  it("決まった語と、上限までの分を持つ", () => {
    for (const result of ["picked", "one-failed", "time-limit"]) {
      for (const reason of ["label", "effort", "undecided"]) {
        const pair = { result, reason, minutes: 42 };
        assert.deepEqual(parsed(pair), { ...done, pair });
      }
    }
    for (const minutes of [0, MAX_PAIR_MINUTES]) {
      assert.deepEqual(parsed({ result: "picked", minutes })?.pair, { result: "picked", minutes });
    }
  });

  it("result が合えば、合わない reason・minutes と知らない項目だけを捨てる", () => {
    for (const minutes of [-1, 1.5, "42", null, MAX_PAIR_MINUTES + 1]) {
      const given = { result: "picked", reason: "難しい", minutes, note: "文" };
      assert.deepEqual(parsed(given)?.pair, { result: "picked" }, JSON.stringify(minutes));
    }
    const pair = { result: "picked", reason: "label" };
    assert.deepEqual(parsed({ ...pair, minutes: -1 })?.pair, pair);
  });

  it("result が合わなければ丸ごと捨て、/done は受ける（pair のキーを持たない）", () => {
    for (const bad of [undefined, null, "picked", [], {}, { result: "won", minutes: 1 }]) {
      assert.deepEqual(parsed(bad), done, JSON.stringify(bad));
    }
  });

  it("pr-created のほかの終わり方では読まない", () => {
    for (const outcome of ["blocked", "failed", "fixed"]) {
      const given = { ...done, outcome };
      assert.deepEqual(parseDoneInput({ ...given, pair: { result: "picked" } }), given);
    }
  });
});
