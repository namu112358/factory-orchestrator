import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

const SCRIPT = resolve(import.meta.dirname, "../../scripts/debt-gate.ts");

/** 手元の書きかけに左右されないように、比べる先を、変更の無い一時のリポジトリに向ける */
const repo = mkdtempSync(join(tmpdir(), "debt-gate-"));
const git = (...args: string[]) => {
  const { status, stderr } = spawnSync(
    "/usr/bin/git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: repo, encoding: "utf8" },
  );
  assert.equal(status, 0, stderr);
};
git("init", "--quiet");
writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
git("add", "a.ts");
git("commit", "--quiet", "--no-gpg-sign", "-m", "a");
after(() => rmSync(repo, { recursive: true, force: true }));

const gate = (base: string) =>
  spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT], {
    env: {
      ...process.env,
      DEBT_BASE: base,
      GIT_DIR: join(repo, ".git"),
      GIT_WORK_TREE: repo,
    },
    encoding: "utf8",
  });

describe("負債の検査（Qlty）", () => {
  it("変えたファイルが無ければ通る", () => {
    const { status, stdout, stderr } = gate("HEAD");
    assert.equal(status, 0, stderr);
    assert.match(stdout, /変えた 0 ファイル/u);
  });

  it("土台の commit が見つからないときは、黙って通さない", () => {
    const { status, stderr } = gate("no-such-commit");
    assert.equal(status, 1);
    assert.match(stderr, /土台の commit が見つからない/u);
  });
});
