/**
 * 引数で受けたパスの確かめ。ファイルは一時のディレクトリに作る。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { checkedPaths } from "../../scripts/paths.ts";

describe("checkedPaths", () => {
  const cwd = mkdtempSync(join(tmpdir(), "render-cwd-"));
  writeFileSync(join(cwd, "wrangler.jsonc"), "{}");
  mkdirSync(join(cwd, "sub"));
  const opts = { base: join(cwd, "wrangler.jsonc"), out: join(cwd, "wrangler.deploy.local.jsonc") };

  it("元の設定と作るファイルは今のディレクトリ、名前の一覧はそこか一時のディレクトリ、秘密の値は一時のディレクトリの中なら通す", () => {
    const temp = mkdtempSync(join(tmpdir(), "render-temp-"));
    const checked = checkedPaths(
      { ...opts, namesOut: join(cwd, "names.json"), secretsOut: join(temp, "s.json") },
      cwd,
      { RUNNER_TEMP: temp },
    );
    assert.equal(checked.base, join(cwd, "wrangler.jsonc"));
    assert.equal(checked.secretsOut, join(temp, "s.json"));
    assert.equal(checkedPaths(opts, cwd, {}).namesOut, undefined);
  });

  it("今のディレクトリの外の元の設定・作るファイル、一時のディレクトリの外の秘密の値は断る", () => {
    const outside = mkdtempSync(join(tmpdir(), "render-outside-"));
    writeFileSync(join(outside, "wrangler.jsonc"), "{}");
    const refuse = (o: Partial<typeof opts> & { secretsOut?: string }) =>
      assert.throws(() => checkedPaths({ ...opts, ...o }, cwd, {}), /外/u, JSON.stringify(o));
    refuse({ base: join(outside, "wrangler.jsonc") });
    refuse({ out: join(outside, "wrangler.x.local.jsonc") });
    refuse({ out: join(cwd, "sub", "..", "..", "wrangler.x.local.jsonc") });
    // 作業の木（一時のディレクトリの外）には書かせない
    refuse({ secretsOut: join(process.cwd(), "s.json") });
    // 中にあっても、外を指すシンボリックリンクには書かない
    symlinkSync(join(outside, "wrangler.jsonc"), join(cwd, "wrangler.link.local.jsonc"));
    refuse({ out: join(cwd, "wrangler.link.local.jsonc") });
  });
});
