/**
 * 直しの試し（Issue #93）。`docs/trials/issue-93.md` があることを確かめる。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";

describe("直しの試し（Issue #93）", () => {
  it.skip("試しのメモ docs/trials/issue-93.md がある", () => {
    assert.ok(existsSync(new URL("../../docs/trials/issue-93.md", import.meta.url)));
  });
});
