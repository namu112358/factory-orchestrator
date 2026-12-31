import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { type Change, select } from "../../scripts/changed-tests.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");

const edited = (...paths: string[]): Change[] => paths.map((path) => ({ status: "M", path }));

/** 仮のリポジトリ。中身は、ファイルの名前から本文を引く表 */
const inside = (files: Record<string, string>, entry = true) => {
  const tests = Object.keys(files).filter((path) => path.includes(".test."));
  return (changes: Change[] | null) =>
    select({ entry }, { tests, changes, read: (path) => files[path] ?? null });
};

const WORKER = inside({
  "src/index.ts": `import { a } from "./a.ts"; import guide from "../docs/guide.md";`,
  "src/a.ts": "",
  "src/b.ts": `export type { C } from "./c.ts";`,
  "src/c.ts": "",
  "src/scope.ts": "export const directorOf = (env) => env.DIRECTOR;",
  "docs/guide.md": `import "./ではない"`,
  "queries/q.sql": "",
  "test/worker/support/bench.ts": "env.DIRECTOR.getByName(name)",
  "test/worker/entry.test.ts": `import { exports } from "cloudflare:workers";`,
  "test/worker/bench.test.ts": `import { f } from "./support/bench.ts";`,
  "test/worker/self.test.ts": `import { SELF } from "cloudflare:test";`,
  "test/worker/scope.test.ts": `import { directorOf } from "../../src/scope.ts";`,
  "test/worker/b.test.ts": `import { b } from "../../src/b.ts";\nconst q = await import("../../queries/q.sql?raw");`,
});
const RUNNING = ["entry", "bench", "self", "scope"].map((name) => `test/worker/${name}.test.ts`);

describe("変更に関わるテストを選ぶ（select）", () => {
  it("import のつながりで届くテストを選ぶ。型だけの import・動的な import・?raw の付いた import もたどる", () => {
    assert.deepEqual(WORKER(edited("queries/q.sql")), { files: ["test/worker/b.test.ts"] });
    assert.deepEqual(WORKER(edited("test/worker/b.test.ts")), { files: ["test/worker/b.test.ts"] });
    assert.deepEqual(WORKER(edited("src/c.ts")), { files: [...RUNNING, "test/worker/b.test.ts"] });
  });

  it("src/ か、Worker の入り口から届くものが変われば、実行環境から Worker を動かすテストを全部選ぶ", () => {
    assert.deepEqual(WORKER(edited("src/a.ts")), { files: RUNNING });
    assert.deepEqual(WORKER(edited("docs/guide.md")), { files: RUNNING });
  });

  it("つながりに出てこない文書や道具の変更では、1 つも選ばない", () => {
    for (const path of ["README.md", "docs/other.md", "scripts/x.ts", ".github/workflows/ci.yml"])
      assert.deepEqual(WORKER(edited(path)), { files: [] }, path);
    assert.deepEqual(WORKER([]), { files: [] });
  });

  it("設定・依存・マイグレーション・テストの共通の部品・選び方そのものの変更では、全部流す", () => {
    for (const path of [
      "vitest.config.ts",
      "console/vite.config.ts",
      "console/vitest.config.ts",
      "wrangler.jsonc",
      "wrangler.console.jsonc",
      "tsconfig.json",
      "tsconfig.core.json",
      "console/tsconfig.json",
      "local-ci.json",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "migrations/0001_a.sql",
      "test/worker/setup.ts",
      "test/worker/support/bench.ts",
      "test/console/support.tsx",
      "test/support/fetch-guard.mjs",
      "scripts/changed-tests.ts",
    ])
      assert.ok("all" in WORKER(edited("README.md", path)), path);
  });

  it("差分を読めない・消えたファイルがある・知らない場所が変わった・import を解けないときは、全部流す", () => {
    assert.ok("all" in WORKER(null));
    assert.ok("all" in WORKER([{ status: "D", path: "docs/old.md" }]));
    assert.ok("all" in WORKER([{ status: "T", path: "docs/old.md" }]));
    assert.ok("all" in WORKER(edited("somewhere/new.txt")));
    assert.ok("all" in WORKER(edited(".npmrc")));
    for (const text of [
      `import "../../src/none.ts";`,
      `import { x } from "..";`,
      "await import(`../../src/${name}.ts`);",
      "await import(/* 注釈 */ name);",
      `import.meta.glob("../../src/*.ts");`,
    ]) {
      const broken = inside({ "src/index.ts": "", "test/worker/x.test.ts": text });
      assert.ok("all" in broken(edited("README.md")), text);
    }
  });

  it("画面のテストは、@ の別名もたどってつながりだけで選ぶ", () => {
    const screens = inside(
      {
        "console/src/ui/button.tsx": `import "../styles.css?url";`,
        "console/src/styles.css": "",
        "src/shared.ts": "",
        "test/console/a.test.tsx": `import { Button } from "@/ui/button";`,
        "test/console/b.test.tsx": `import { s } from "../../src/shared.ts"; exports;`,
      },
      false,
    );
    assert.deepEqual(screens(edited("console/src/styles.css")), {
      files: ["test/console/a.test.tsx"],
    });
    assert.deepEqual(screens(edited("src/shared.ts")), { files: ["test/console/b.test.tsx"] });
    assert.deepEqual(screens(edited("src/other.ts")), { files: [] });
  });
});

describe("このリポジトリのテストで選ぶ", () => {
  const read = (path: string) => {
    const file = join(ROOT, path);
    return existsSync(file) && statSync(file).isFile() ? readFileSync(file, "utf8") : null;
  };
  const tests = globSync("test/worker/**/*.test.ts", { cwd: ROOT });
  const chosen = (path: string) => {
    const scope = select({ entry: true }, { tests, changes: edited(path), read });
    assert.ok("files" in scope, JSON.stringify(scope));
    return new Set(scope.files);
  };

  it("入り口の経路を変えたら、import のつながりが無い state-env も流す", () => {
    assert.ok(chosen("src/index.ts").has("test/worker/state-env.test.ts"));
  });

  it("オーケストレーターを変えたら、テストの台を使うテストと、口を通して動かすテストを流す", () => {
    const files = chosen("src/director/plan.ts");
    const onBench = tests.filter((test) => read(test)?.includes('"./support/factory.ts"'));
    assert.ok(onBench.length > 50);
    for (const test of [
      ...onBench.filter((name) => /\bFactory\b/u.test(read(name) ?? "")),
      "test/worker/registry.test.ts",
      "test/worker/repositories.test.ts",
    ])
      assert.ok(files.has(test), test);
  });

  it("README だけなら、1 つも流さない", () => {
    assert.equal(chosen("README.md").size, 0);
  });
});
