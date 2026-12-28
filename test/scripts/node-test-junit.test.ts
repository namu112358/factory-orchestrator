import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import type { TestEvent } from "node:test/reporters";

import nodeTestJunit from "../../scripts/node-test-junit.ts";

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
      const cases = [...stdout.matchAll(/<testcase name="([^"]*)"/gu)].map(([, name]) => name);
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

  // 上のテストは別のプロセスで流すので、カバレッジに数えられない。同じ形の出来事を直に渡す
  it("ファイルの分からないテストは、組と題だけにする", async () => {
    const at = (type: string, name: string, nesting: number, file?: string) => ({
      type,
      data: { name, nesting, file, details: { duration_ms: 1 }, testNumber: 1 },
    });
    const events = [
      at("test:start", "組", 0),
      at("test:start", "題", 1),
      at("test:pass", "題", 1),
      at("test:pass", "組", 0),
      at("test:start", "題", 0, join(process.cwd(), "test/a.test.ts")),
      at("test:pass", "題", 0, join(process.cwd(), "test/a.test.ts")),
      { type: "test:diagnostic", data: { message: "終わり", nesting: 0 } },
    ];
    async function* source() {
      yield* events as TestEvent[];
    }
    let xml = "";
    for await (const chunk of nodeTestJunit(source())) xml += chunk;
    assert.deepEqual(
      [...xml.matchAll(/<testcase name="([^"]*)"/gu)].map(([, name]) => name),
      ["組 > 題", "test/a.test.ts > 題"],
    );
    assert.match(xml, /終わり/u);
  });
});
