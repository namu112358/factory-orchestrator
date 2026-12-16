/**
 * 直しの試し（Issue #143）。`docs/trials/issue-143.md` があることを確かめる。
 * 最初の PR では、試しの仕掛けとして `it.skip` で置く（Issue #143）。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";

describe("直しの試し（Issue #143）", () => {
  it.skip("試しのメモ docs/trials/issue-143.md がある", () => {
    assert.ok(existsSync(new URL("../../docs/trials/issue-143.md", import.meta.url)));
  });
});
