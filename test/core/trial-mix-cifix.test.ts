/**
 * CI が落ちて直す試し（組 mix。Issue #163）。最初の PR では、わざと落ちる形で置いた。
 * 直しの仕事で `assert.strictEqual(1, 1)` に直した。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

describe("CI が落ちて直す試し（組 mix。Issue #163）", () => {
  it("直しの仕事の後は通る", () => {
    assert.strictEqual(1, 1);
  });
});
