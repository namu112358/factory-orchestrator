import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const REPORTER = resolve(import.meta.dirname, "../../scripts/node-test-annotations.ts");
const PASSING = 'it("通る", () => {});';
const FAILING = [
  'describe("組", () => { it("落ちる", () => { throw new Error("x"); }); });',
  'it("後で直す", { todo: true }, () => { throw new Error("y"); });',
].join("\n");

/** CI（package.json の coverage:node）と同じく、dot と同じ stdout に出す */
const run = (body: string, actions: string): { status: number | null; lines: string[] } => {
  const dir = mkdtempSync(join(tmpdir(), "node-test-annotations-"));
  try {
    writeFileSync(
      join(dir, "a.test.mjs"),
      `import { describe, it } from "node:test";\nvoid describe;\n${PASSING}\n${body}\n`,
    );
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        "--test",
        "--test-reporter=dot",
        "--test-reporter-destination=stdout",
        `--test-reporter=${REPORTER}`,
        "--test-reporter-destination=stdout",
        "a.test.mjs",
      ],
      { cwd: dir, encoding: "utf8", env: { ...env, GITHUB_ACTIONS: actions } },
    );
    return { status: result.status, lines: result.stdout.split("\n") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("node:test の注釈", () => {
  it("落ちたテストだけを、行の頭から出す", () => {
    const { status, lines } = run(FAILING, "true");
    assert.equal(status, 1);
    assert.deepEqual(
      lines.filter((line) => line.includes("::error")),
      ["::error file=a.test.mjs,line=4,title=node%3Atest::落ちる"],
    );
  });

  it("手元では出さず、通ったテストを落とさない", () => {
    const { status, lines } = run("", "");
    assert.equal(status, 0);
    assert.ok(!lines.some((line) => line.includes("::error")));
  });
});
