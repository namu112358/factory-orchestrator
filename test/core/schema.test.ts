import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isFireRequest } from "../../src/dispatch/core/dispatch.ts";
import { parsePreReview } from "../../src/dispatch/core/prereview.ts";
import { parseClaimInput, parseDoneInput } from "../../src/dispatch/core/run.ts";

describe("Valibot のスキーマ（手書きの検査と同じ振る舞い）", () => {
  it("v.object は配列を受けるが、外から来る値の検査は配列を断る", () => {
    const claim = Object.assign([], { issue: 1, run: 1 });
    assert.equal(parseClaimInput(claim), null);
    assert.equal(isFireRequest(Object.assign([], { issue: 1, run: 1, job: "fix" })), false);
    assert.equal(parsePreReview(Object.assign([], { rounds: 1 })), undefined);
  });

  it("値が undefined の任意の項目は、無いものとして読み、キーを持たない", () => {
    assert.deepEqual(parseClaimInput({ issue: 1, run: 2, session_id: undefined }), {
      issue: 1,
      run: 2,
    });
    assert.deepEqual(parsePreReview({ rounds: undefined, result: "passed" }), { result: "passed" });
    assert.deepEqual(
      parseDoneInput({ issue: 1, run: 2, outcome: "failed", prereview: undefined }),
      {
        issue: 1,
        run: 2,
        outcome: "failed",
      },
    );
  });

  it("NaN・Infinity は整数として受けない", () => {
    assert.equal(parseClaimInput({ issue: NaN, run: 1 }), null);
    assert.equal(parseClaimInput({ issue: 1, run: Infinity }), null);
  });
});
