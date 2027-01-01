/**
 * 書く行数の見積もりの道具が読んでよい場所。道具を別の node で、一時のディレクトリを今のディレクトリにして流す。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/estimate-d1-writes.ts", import.meta.url));
const SCHEMA = fileURLToPath(new URL("fixtures/d1-writes/schema/", import.meta.url));

const temp = (prefix: string): string => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const work = temp("estimate-work-");
const runnerTemp = temp("estimate-runner-");
const outside = temp("estimate-out-");
mkdirSync(join(work, "migrations"));
for (const f of ["0001_init.sql", "0002_rebuild.sql"]) {
  copyFileSync(join(SCHEMA, f), join(work, "migrations", f));
  copyFileSync(join(SCHEMA, f), join(outside, f));
}
const counts = JSON.stringify([
  {
    results: [
      { name: "logs", n: 100 },
      { name: "items", n: 40 },
    ],
  },
]);
for (const dir of [work, runnerTemp, outside]) writeFileSync(join(dir, "counts.json"), counts);

const run = (args: readonly string[]) =>
  spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT, ...args], {
    cwd: work,
    env: { PATH: process.env["PATH"] ?? "", RUNNER_TEMP: runnerTemp },
    encoding: "utf8",
  });

describe("estimate-d1-writes が読む場所", () => {
  it("今のディレクトリのマイグレーションと、今のディレクトリか RUNNER_TEMP の行数のファイルを読む", () => {
    for (const rows of ["counts.json", join(runnerTemp, "counts.json")]) {
      const r = run(["migrations/0002_rebuild.sql", "--rows-file", rows, "--remaining", "1000"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /合計: 426 行/u);
    }
  });

  it("14 桁のマイグレーションを受け、それより前の番号のファイルだけを前提に読む", () => {
    const dir = join(work, "mixed");
    mkdirSync(dir);
    const sql = {
      "0001_logs.sql": "CREATE TABLE logs (id INTEGER PRIMARY KEY, a TEXT, b TEXT, c TEXT);",
      "20270101000000_index_a.sql": "CREATE INDEX logs_a ON logs (a);",
      "20270101000001_fill.sql": "UPDATE logs SET a = '', b = '', c = '';",
      "20270101000002_index_b.sql":
        "CREATE INDEX logs_b ON logs (b); CREATE INDEX logs_c ON logs (c);",
    };
    for (const [name, text] of Object.entries(sql)) writeFileSync(join(dir, name), text);
    const r = run(["mixed/20270101000001_fill.sql", "--rows", "logs=100"]);
    assert.equal(r.status, 0, r.stderr);
    // 100 行 × (1 + 前に足した索引 1)。後の番号の索引 2 つは数えない
    assert.match(r.stdout, /合計: 200 行/u);
  });

  it("今のディレクトリの外のマイグレーション・--schema-dir・行数のファイルは読まずに、誤りで終わる", () => {
    for (const args of [
      [join(outside, "0002_rebuild.sql"), "--rows-file", "counts.json"],
      ["migrations/0002_rebuild.sql", "--schema-dir", outside, "--rows-file", "counts.json"],
      ["migrations/0002_rebuild.sql", "--rows-file", join(outside, "counts.json")],
      ["migrations/0002_rebuild.sql", "--rows-file", join("..", basename(outside), "counts.json")],
    ]) {
      const r = run(args);
      assert.equal(r.status, 1, args.join(" "));
      assert.match(r.stderr, /外/u, args.join(" "));
      assert.doesNotMatch(r.stdout, /合計/u, args.join(" "));
    }
  });
});
