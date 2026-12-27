import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import type { TestEvent } from "node:test/reporters";

import nodeTestAnnotations from "../../scripts/node-test-annotations.ts";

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

describe("node:test の注釈（出来事ごと）", () => {
  const before = process.env.GITHUB_ACTIONS;
  afterEach(() => {
    if (before === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = before;
  });

  const failure = (name: string, more: object = {}, failureType = "testCodeFailure") => ({
    type: "test:fail",
    data: {
      name,
      details: { error: Object.assign(new Error("x"), { failureType }) },
      ...more,
    },
  });
  const events = [
    { type: "test:pass", data: { name: "通った" } },
    failure("場所あり", { file: resolve("test/core/a.test.ts"), line: 7 }),
    failure("行なし", { file: resolve("test/core/a.test.ts") }),
    failure("場所なし"),
    failure("後で直す", { todo: true }),
    failure("組", {}, "subtestsFailed"),
  ];
  const collect = async (actions: string): Promise<string[]> => {
    process.env.GITHUB_ACTIONS = actions;
    const source = Readable.from(events) as AsyncIterable<TestEvent>;
    const lines: string[] = [];
    for await (const line of nodeTestAnnotations(source)) lines.push(line);
    return lines;
  };

  it("落ちたテストを、分かるだけの場所で出し、組と todo を除く", async () => {
    assert.deepEqual(await collect("true"), [
      "\n::error file=test/core/a.test.ts,line=7,title=node%3Atest::場所あり\n",
      "\n::error file=test/core/a.test.ts,line=1,title=node%3Atest::行なし\n",
      "\n::error title=node%3Atest::場所なし\n",
    ]);
  });

  it("GitHub Actions の外では出さない", async () => {
    assert.deepEqual(await collect(""), []);
  });
});
