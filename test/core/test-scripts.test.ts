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
      globsOf(scripts["test:coverage"]).toSorted(byCodeUnit),
      fromTest.toSorted(byCodeUnit),
    );
  });

  it("Vitest と ast-grep の規則のテストも流す", () => {
    assert.equal(scripts["test:worker"], "vitest run");
    assert.ok(
      scripts["test:coverage"].startsWith(
        `vitest run --coverage && ${scripts["test:console"]} --coverage && `,
      ),
    );
    assert.deepEqual(runsOf(scripts["test:coverage"]), ["build:console", "test:rules"]);
  });

  it("管理画面を組み立ててから、組み立てた管理画面のテストを流す", () => {
    for (const name of ["test:built", "test:coverage"]) {
      const built = scripts[name].indexOf("node --run build:console && ");
      assert.ok(built !== -1 && built < scripts[name].indexOf("test/built/"), name);
    }
  });
});
