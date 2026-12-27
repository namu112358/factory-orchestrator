// CI は pnpm test ではなく pnpm run test:coverage を流すので、テストの一覧が package.json の 2 か所にある。
// 片方だけを直して、手元では流れるのに CI では流れないテストができないように、2 つを突き合わせる
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { byCodeUnit } from "../../src/flow/core/order.ts";

const { scripts } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { scripts: Record<string, string> };

const NODE_TESTS = ["test:core", "test:hooks", "test:scripts", "test:built"];

const COVERED = ["coverage:worker", "coverage:console", "coverage:node", "test:rules"];

/** node --test に渡すテストの場所（"…" で囲んだ glob） */
const globsOf = (command: string): string[] =>
  [...command.matchAll(/"(test\/[^"]+\.test\.ts)"/gu)].map((m) => m[1]);

const runsOf = (command: string): string[] =>
  [...command.matchAll(/node --run (\S+)/gu)].map((m) => m[1]);

describe("CI のテスト（pnpm run test:coverage）は、pnpm test と同じテストを流す", () => {
  it("pnpm test が流すのは、test:coverage が受け持つものだけ", () => {
    assert.deepEqual(
      runsOf(scripts.test).toSorted(byCodeUnit),
      [...NODE_TESTS, "test:rules", "test:console", "test:worker"].toSorted(byCodeUnit),
    );
  });

  it("node:test の場所が同じ", () => {
    const fromTest = NODE_TESTS.flatMap((name) => globsOf(scripts[name]));
    assert.ok(fromTest.length >= NODE_TESTS.length);
    assert.deepEqual(
      globsOf(scripts["coverage:node"]).toSorted(byCodeUnit),
      fromTest.toSorted(byCodeUnit),
    );
  });

  it("Vitest と ast-grep の規則のテストも流す", () => {
    assert.equal(scripts["test:worker"], "vitest run");
    assert.equal(scripts["coverage:worker"], `${scripts["test:worker"]} --coverage`);
    assert.equal(scripts["coverage:console"], `${scripts["test:console"]} --coverage`);
    assert.deepEqual(runsOf(scripts["test:coverage"]), COVERED);
  });

  it("管理画面を組み立ててから、組み立てた管理画面のテストを流す", () => {
    for (const name of ["test:built", "coverage:node"]) {
      const built = scripts[name].indexOf("node --run build:console && ");
      assert.ok(built !== -1 && built < scripts[name].indexOf("test/built/"), name);
    }
  });
});

describe("CI の check は、検査を 1 つずつ最後まで流す", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const check = workflow
    .slice(workflow.indexOf("\n  check:\n"), workflow.indexOf("\n  sonar:\n"))
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  const steps = check
    .slice(check.indexOf("\n    steps:\n"))
    .split(/\n {6}- /u)
    .slice(1);
  const ran = [
    ...check.matchAll(/^ *(?:run:|-) *pnpm run (\S+)(?: --(?:reporter|format) github.*)?$/gmu),
  ].map((m) => m[1]);

  it("手元の typecheck・format:check・lint・テストの全部を流す", () => {
    const lint = runsOf(scripts.lint).filter((name) => name !== "debt");
    assert.ok(runsOf(scripts.lint).includes("debt"));
    assert.deepEqual(
      ran.toSorted(byCodeUnit),
      ["typecheck", "format:check", ...lint, "debt:fallow", "debt:qlty", ...COVERED].toSorted(
        byCodeUnit,
      ),
    );
  });

  it("落ちたのに通る書き方が無い", () => {
    assert.doesNotMatch(check, /continue-on-error|\|\| *(?:true|:)/u);
  });

  it("コマンドを流す段は、まとめに出る id を持ち、前が落ちても流れる（用意とまとめを除く）", () => {
    const commands = steps.filter((step) => /^(?: {8})?run:/mu.test(step));
    assert.ok(commands.length > ran.length);
    for (const step of commands) {
      if (step.startsWith("name: 落ちた検査をまとめる")) continue;
      assert.match(step, /^(?: {8})?id: [\w-]+$/mu, step);
      if (step.startsWith("id: install")) continue;
      assert.match(step, /^ {8}if: \$\{\{ !cancelled\(\) /mu, step);
    }
  });
});
