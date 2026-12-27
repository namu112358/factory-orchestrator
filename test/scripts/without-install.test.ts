// 依存を入れない場所で流すスクリプトが、依存を読んでいないことを確かめる。手元と check には node_modules があるので、
// ほかのテストは読んでいても通ってしまう（Issue #1096）
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "../..");
const read = (path: string): string => readFileSync(resolve(ROOT, path), "utf8");

/** 人や AI のセッションが、pnpm install の前に流すもの（AGENTS.md の「決まり」） */
const BY_HAND = ["scripts/open-pull.ts"];

const jobsOf = (workflow: string): string[] =>
  workflow.slice(workflow.indexOf("\njobs:\n")).split(/\n {2}(?=[\w-]+:\n)/u);

/** ジョブの中で、pnpm install より前に（無ければ全部）流すスクリプト */
const beforeInstall = (job: string): string[] => {
  const installed = job.search(/^(?: {6}- | {8})run: pnpm install\b/mu);
  const steps = installed === -1 ? job : job.slice(0, installed);
  return steps
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .flatMap((line) => /\bnode (?:--[\w-]+ )*(scripts\/[\w/-]+\.ts)/u.exec(line)?.[1] ?? []);
};

/** 動くときに残る import だけ（型だけの import は、node が消す） */
const importsOf = (source: string): string[] =>
  [
    ...source.matchAll(
      /^(?:import|export)\s(?!type\b)(?:[^"';]*?\sfrom\s)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/gmu,
    ),
  ].map(([, from, dynamic]) => from ?? dynamic);

/** たどれるファイルの中で読む、依存の名前 */
const packagesFrom = (entry: string): string[] => {
  const seen = new Set<string>();
  const found: string[] = [];
  const visit = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    if (!/\.[cm]?[jt]s$/u.test(path)) return;
    assert.ok(existsSync(path), path);
    for (const from of importsOf(readFileSync(path, "utf8"))) {
      if (from.startsWith(".")) visit(resolve(dirname(path), from));
      else if (!from.startsWith("node:")) found.push(`${path.slice(ROOT.length + 1)} → ${from}`);
    }
  };
  visit(resolve(ROOT, entry));
  return found;
};

describe("依存を入れずに流すスクリプト", () => {
  const inWorkflows = globSync(".github/workflows/*.yml", { cwd: ROOT }).flatMap((path) =>
    jobsOf(read(path)).flatMap(beforeInstall),
  );

  it("依存を読まない", () => {
    assert.ok(inWorkflows.includes("scripts/check-pr-title.ts"));
    for (const script of new Set([...inWorkflows, ...BY_HAND]))
      assert.deepEqual(packagesFrom(script), [], script);
  });

  it("別のファイルを通して読む依存も見つけ、型だけの import は数えない", () => {
    assert.ok(packagesFrom("src/flow/core/rules.ts").some((from) => from.endsWith("→ valibot")));
    assert.deepEqual(importsOf('import type { A } from "a";\nimport {\n  b,\n} from "b";\n'), [
      "b",
    ]);
  });

  it("pnpm install の後のものは見ない", () => {
    const job =
      "  a:\n      - run: node scripts/a.ts\n      - run: pnpm install\n      - run: node scripts/b.ts\n";
    assert.deepEqual(beforeInstall(job), ["scripts/a.ts"]);
  });
});
