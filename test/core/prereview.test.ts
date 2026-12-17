import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MAX_PRE_REVIEW_BLOCKING,
  MAX_PRE_REVIEW_ROUNDS,
  parsePreReview,
} from "../../src/dispatch/core/prereview.ts";
import { parseDoneInput } from "../../src/dispatch/core/run.ts";

describe("parsePreReview（push の前のレビューの結果。Issue #68）", () => {
  it("形の合う項目をすべて拾う", () => {
    assert.deepEqual(parsePreReview({ rounds: 2, rejections: 1, result: "passed", blocking: 3 }), {
      rounds: 2,
      rejections: 1,
      result: "passed",
      blocking: 3,
    });
    assert.deepEqual(parsePreReview({ rounds: 0, rejections: 0, result: "skipped", blocking: 0 }), {
      rounds: 0,
      rejections: 0,
      result: "skipped",
      blocking: 0,
    });
    assert.deepEqual(parsePreReview({ result: "gave-up" }), { result: "gave-up" });
  });

  it("形の合わない項目だけを捨てる", () => {
    assert.deepEqual(
      parsePreReview({ rounds: -1, rejections: 1.5, result: "ok", blocking: "3" }),
      undefined,
    );
    assert.deepEqual(
      parsePreReview({ rounds: 3, rejections: "2", result: "PASSED", blocking: 4 }),
      {
        rounds: 3,
        blocking: 4,
      },
    );
    assert.deepEqual(
      parsePreReview({
        rounds: MAX_PRE_REVIEW_ROUNDS + 1,
        rejections: MAX_PRE_REVIEW_ROUNDS,
        blocking: MAX_PRE_REVIEW_BLOCKING + 1,
      }),
      { rejections: MAX_PRE_REVIEW_ROUNDS },
    );
    assert.deepEqual(parsePreReview({ rounds: Number.NaN, result: null }), undefined);
  });

  it("オブジェクトでない・合う項目が無いときは undefined", () => {
    for (const v of [undefined, null, 3, "passed", [1, 2], {}, { comments: ["本文"] }]) {
      assert.equal(parsePreReview(v), undefined);
    }
  });

  it("知らない項目（指摘の本文など）は持たない", () => {
    assert.deepEqual(parsePreReview({ result: "passed", findings: ["止める指摘の本文"] }), {
      result: "passed",
    });
  });
});

describe("parseDoneInput の prereview", () => {
  it("項目が無ければ、今までと同じ形（prereview のキーを持たない）", () => {
    const input = parseDoneInput({ issue: 7, run: 2, outcome: "pr-created" });
    assert.deepEqual(input, { issue: 7, run: 2, outcome: "pr-created" });
    assert.equal(input !== null && "prereview" in input, false);
  });

  it("合う項目だけを拾う", () => {
    assert.deepEqual(
      parseDoneInput({
        issue: 7,
        run: 2,
        outcome: "fixed",
        prereview: { rounds: 1, rejections: 0, result: "passed", blocking: -2 },
      }),
      {
        issue: 7,
        run: 2,
        outcome: "fixed",
        prereview: { rounds: 1, rejections: 0, result: "passed" },
      },
    );
  });

  it("prereview の形が合わなくても、/done そのものは読める（キーを持たない）", () => {
    for (const prereview of ["passed", [1], null, { rounds: "x" }]) {
      assert.deepEqual(parseDoneInput({ issue: 7, run: 2, outcome: "blocked", prereview }), {
        issue: 7,
        run: 2,
        outcome: "blocked",
      });
    }
  });

  it("prereview があっても、/done の本体の形が合わなければ null", () => {
    assert.equal(
      parseDoneInput({ issue: 7, run: 2, outcome: "merged", prereview: { result: "passed" } }),
      null,
    );
  });
});
