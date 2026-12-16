/**
 * CI が落ちて直す試し（Issue #156）。最初の PR では、わざと落ちる形で置いた。
 * 直しの仕事で `assert.strictEqual(1, 1)` に直し、通る形にした。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

describe("CI が落ちて直す試し（Issue #156）", () => {
  it("直しの仕事で通る形にした", () => {
    assert.strictEqual(1, 1);
  });
});
