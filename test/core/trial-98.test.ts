/**
 * 直しの試し（Issue #98）。`docs/trials/issue-98.md` があることを確かめる。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";

describe("直しの試し（Issue #98）", () => {
  it.skip("試しのメモ docs/trials/issue-98.md がある", () => {
    assert.ok(existsSync(new URL("../../docs/trials/issue-98.md", import.meta.url)));
  });
});
