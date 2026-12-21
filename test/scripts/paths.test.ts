/**
 * 引数で受けたパスの確かめ。ファイルは一時のディレクトリに作る。
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { dirInside, fileInside, readInside, tempDir, writeInside } from "../../scripts/paths.ts";

describe("fileInside", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "paths-in-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "paths-out-")));
  writeFileSync(join(dir, "a.json"), "{}");
  writeFileSync(join(outside, "b.json"), "{}");
  mkdirSync(join(dir, "sub"));
  symlinkSync(join(outside, "b.json"), join(dir, "link.json"));
  symlinkSync(join(outside, "gone.json"), join(dir, "dangling.json"));
  // 名前が dir で始まる隣のディレクトリ（区切りまで比べないと中と見誤る）
  const sibling = `${dir}-x`;
  mkdirSync(sibling);

  it("中のファイルは、あってもまだ無くても実のパスで通す", () => {
    assert.equal(fileInside(join(dir, "a.json"), dir), join(dir, "a.json"));
    assert.equal(fileInside(join(dir, "sub", "..", "new.json"), dir), join(dir, "new.json"));
    assert.equal(fileInside(join(dir, "sub", "new.json"), dir), join(dir, "sub", "new.json"));
  });

  it("外のファイル・`..` で出るパス・外を指すシンボリックリンク・指す先の無いシンボリックリンクは断る", () => {
    for (const path of [
      join(outside, "b.json"),
      join(outside, "new.json"),
      join(sibling, "new.json"),
      join(dir, "..", "new.json"),
      join(dir, "sub", "..", "..", "new.json"),
      join(dir, "link.json"),
      join(dir, "dangling.json"),
      dir,
    ])
      assert.throws(() => fileInside(path, dir), /外/u, path);
  });

  it("読み書きは中のファイルだけ。書くときは権限を渡せる", () => {
    assert.equal(readInside(join(dir, "a.json"), dir), "{}");
    assert.throws(() => readInside(join(outside, "b.json"), dir), /外/u);
    writeInside(join(dir, "s.json"), dir, "x", 0o600);
    assert.equal(readFileSync(join(dir, "s.json"), "utf8"), "x");
    assert.equal(statSync(join(dir, "s.json")).mode & 0o777, 0o600);
    writeInside(join(dir, "plain.json"), dir, "y");
    assert.throws(() => writeInside(join(dir, "link.json"), dir, "z"), /外/u);
    assert.equal(readFileSync(join(outside, "b.json"), "utf8"), "{}");
    assert.throws(() => writeInside(join(dir, "dangling.json"), dir, "z"), /外/u);
    assert.equal(existsSync(join(outside, "gone.json")), false);
  });

  it("一時のディレクトリは、RUNNER_TEMP があればそれ、無ければ OS の一時のディレクトリ", () => {
    assert.equal(tempDir({ RUNNER_TEMP: "/runner/temp" }), "/runner/temp");
    assert.equal(tempDir({}), tmpdir());
    assert.equal(tempDir({ RUNNER_TEMP: "" }), tmpdir());
  });
});

describe("dirInside", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dirs-in-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "dirs-out-")));
  mkdirSync(join(dir, "sub"));
  symlinkSync(outside, join(dir, "link"));
  mkdirSync(`${dir}-x`);

  it("dir 自身と中のディレクトリは実のパスで通す", () => {
    assert.equal(dirInside(dir, dir), dir);
    assert.equal(dirInside(join(dir, "sub"), dir), join(dir, "sub"));
    assert.equal(dirInside(join(dir, "sub", ".."), dir), dir);
  });

  it("外・`..` で出るパス・外を指すシンボリックリンクは断る", () => {
    for (const path of [outside, join(dir, ".."), join(dir, "link"), `${dir}-x`])
      assert.throws(() => dirInside(path, dir), /外/u, path);
  });
});
