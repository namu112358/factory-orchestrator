/** 複雑度の例外の一覧（.oxlint-complexity.json）が、今のコードと合うこと（scripts/complexity-ratchet.ts） */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  LIMIT,
  measureComplexity,
  parseExceptions,
  problemsOf,
  readExceptions,
} from "../../scripts/complexity-ratchet.ts";

const list = (entries: Record<string, number>): ReadonlyMap<string, number> =>
  new Map(Object.entries(entries));

describe("このリポジトリの複雑度の例外", () => {
  it("今のコードの値と同じ", () => {
    assert.deepEqual(problemsOf(readExceptions(), measureComplexity()), []);
  });

  it("例外の無いファイルの上限は、.oxlintrc.json と同じ。例外は一覧のほかに書かない", () => {
    const config = readFileSync(new URL("../../.oxlintrc.json", import.meta.url), "utf8");
    const rules = [...config.matchAll(/"complexity": (.*?\]|"\w+")/gu)].map((m) => m[1]);
    assert.deepEqual(rules, [`["error", { "max": ${LIMIT} }]`]);
    assert.match(config, /"extends": \["\.\/\.oxlint-complexity\.json"\]/u);
  });
});

it(".ts 用と .tsx 用に分けた規則は、中身が同じ", () => {
  const rule = (name: string): string =>
    readFileSync(new URL(`../../ast-grep/rules/${name}.yml`, import.meta.url), "utf8").replace(
      /^[\s\S]*?\nlanguage: \w+\n|^id: .*\nlanguage: \w+\n/u,
      "",
    );
  for (const name of [
    "no-inline-suppression",
    "no-nested-template-literal",
    "no-secret-named-literal",
  ])
    assert.equal(rule(`${name}-tsx`), rule(name));
});

describe("一覧の食い違い（problemsOf）", () => {
  const now = list({ "a.ts": 20 });

  it("値が同じなら通る", () => {
    assert.deepEqual(problemsOf(now, now), []);
  });

  it("例外の無いファイルが上限を超えたら落とす", () => {
    assert.match(problemsOf(list({}), now).join("\n"), /15 以下に分ける/u);
  });

  it("例外のあるファイルがもっと複雑になったら、一覧の値でなくコードを直させる", () => {
    const problems = problemsOf(now, list({ "a.ts": 25 }));
    assert.deepEqual(problems, ["a.ts: 複雑度 25。20 以下に分ける"]);
  });

  it("直したのに残した例外と、実際より大きい値は落とす（空いた分だけ、また複雑にできるため）", () => {
    assert.match(problemsOf(now, list({})).join("\n"), /もう例外が要らない/u);
    assert.match(problemsOf(now, list({ "a.ts": 18 })).join("\n"), /18 に減った。.* 20 を下げる/u);
  });
});

describe("一覧の形（parseExceptions）", () => {
  const text = (files: unknown, rules: unknown, more: object = {}): string =>
    JSON.stringify({ overrides: [{ files, rules }], ...more });
  const complexity = ["error", { max: 20 }];

  it("ファイルと値を読む", () => {
    assert.deepEqual(parseExceptions(text(["src/a.ts"], { complexity })), list({ "src/a.ts": 20 }));
  });

  it("ほかの規則・ほかの設定・glob・2 つ以上のファイル・規則を切る書き方は断る", () => {
    for (const bad of [
      text(["src/a.ts"], { complexity, "no-console": "off" }),
      text(["src/a.ts"], { complexity }, { rules: { "import/no-cycle": "off" } }),
      text(["src/a.ts"], { complexity }, { ignorePatterns: ["src/**"] }),
      text(["src/**"], { complexity }),
      text(["src/a.ts", "src/b.ts"], { complexity }),
      text(["src/a.ts"], { complexity: "off" }),
      text(["src/a.ts"], { complexity: ["warn", { max: 20 }] }),
    ])
      assert.throws(
        () => parseExceptions(bad),
        (v) => v instanceof Error,
        bad,
      );
  });

  it("同じファイルを 2 回書けない", () => {
    const one = { files: ["src/a.ts"], rules: { complexity } };
    assert.throws(() => parseExceptions(JSON.stringify({ overrides: [one, one] })), /2 回/u);
  });
});

describe("測り方（measureComplexity）", () => {
  const branches = (n: number): string =>
    `export function f(x) {\n${Array.from({ length: n }, (_, i) => `  if (x === ${i}) return ${i};`).join("\n")}\n}\n`;

  const measure = (files: Record<string, string>): ReadonlyMap<string, number> => {
    const dir = mkdtempSync(join(tmpdir(), "ratchet-"));
    try {
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      return measureComplexity(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("ファイルごとに、いちばん複雑な関数の値を返す。上限ちょうどは返さない", () => {
    const both = branches(16) + branches(19).replace("function f", "function g");
    assert.deepEqual(measure({ "a.js": both, "b.js": branches(14) }), list({ "a.js": 20 }));
  });

  it("そばに置いた設定で規則を切っても、値は見える", () => {
    const off = JSON.stringify({ rules: { complexity: "off" } });
    assert.deepEqual(
      measure({ "a.js": branches(16), ".oxlintrc.json": off }),
      list({ "a.js": 17 }),
    );
  });

  it("読めないファイルがあれば、通さずに投げる", () => {
    assert.throws(() => measure({ "a.js": "export function (" }));
  });
});
