import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const REPORTER = resolve(import.meta.dirname, "../../scripts/node-test-junit.ts");
const TESTS = `
import { describe, it } from "node:test";
it("同じ題", () => {});
describe("外", () => {
  describe("中", () => { it("同じ題", () => {}); });
  it("同じ題", () => { throw new Error("x"); });
});
`;

describe("node:test の JUnit", () => {
  it("同じ題のテストを、ファイルと組で見分けられる", () => {
    const dir = mkdtempSync(join(tmpdir(), "node-test-junit-"));
    try {
      for (const name of ["a", "b"]) writeFileSync(join(dir, `${name}.test.mjs`), TESTS);
      const { NODE_TEST_CONTEXT: _, ...env } = process.env;
      const { status, stdout } = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings",
          "--test",
          `--test-reporter=${REPORTER}`,
          "--test-reporter-destination=stdout",
          "a.test.mjs",
          "b.test.mjs",
        ],
        { cwd: dir, encoding: "utf8", env },
      );
      assert.equal(status, 1);
      const cases = [...stdout.matchAll(/<testcase name="([^"]*)"/gu)].map(([, name]) =>
        name.replaceAll("&gt;", ">"),
      );
      assert.deepEqual(
        cases,
        ["a.test.mjs", "b.test.mjs"].flatMap((file) => [
          `${file} > 同じ題`,
          `${file} > 外 > 中 > 同じ題`,
          `${file} > 外 > 同じ題`,
        ]),
      );
      assert.equal(stdout.match(/<failure /gu)?.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
