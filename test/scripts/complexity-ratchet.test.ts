/** 複雑度の例外の一覧（.oxlint-complexity.json）が、今のコードと合い、土台より増えていないこと（scripts/complexity-ratchet.ts） */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  LIMIT,
  measureComplexity,
  parseExceptions,
  problemsOf,
  readBase,
  readExceptions,
} from "../../scripts/complexity-ratchet.ts";

const list = (entries: Record<string, number>): ReadonlyMap<string, number> =>
  new Map(Object.entries(entries));
const NONE = new Map<string, string>();

describe("このリポジトリの複雑度の例外", () => {
  it("今のコードの値と同じで、土台より増えていない", () => {
    const base = readBase();
    assert.deepEqual(
      problemsOf(readExceptions(), measureComplexity(), base.list, base.renamed),
      [],
    );
  });

  it("例外の無いファイルの上限は、.oxlintrc.json と同じ。例外は一覧のほかに書かない", () => {
    const config = readFileSync(new URL("../../.oxlintrc.json", import.meta.url), "utf8");
    const rules = [...config.matchAll(/"complexity": (.*?\]|"\w+")/gu)].map((m) => m[1]);
    assert.deepEqual(rules, [`["error", { "max": ${LIMIT} }]`]);
    assert.match(config, /"extends": \["\.\/\.oxlint-complexity\.json"\]/u);
  });
});

it("無効化のコメントを止める規則は、.ts と .tsx で同じ", () => {
  const rule = (name: string): string =>
    readFileSync(new URL(`../../ast-grep/rules/${name}.yml`, import.meta.url), "utf8").replace(
      /^[\s\S]*?\nlanguage: \w+\n|^id: .*\nlanguage: \w+\n/u,
      "",
    );
  assert.equal(rule("no-inline-suppression-tsx"), rule("no-inline-suppression"));
});

describe("一覧の食い違い（problemsOf）", () => {
  const now = list({ "a.ts": 20 });

  it("値が同じか、土台より減っていれば通る", () => {
    assert.deepEqual(problemsOf(now, now, now, NONE), []);
    assert.deepEqual(problemsOf(now, now, list({ "a.ts": 30, "b.ts": 16 }), NONE), []);
  });

  it("土台に無い例外と、土台より大きい値は落とす", () => {
    assert.match(problemsOf(now, now, list({}), NONE).join("\n"), /増やせない（土台は 例外なし/u);
    assert.match(
      problemsOf(now, now, list({ "a.ts": 19 }), NONE).join("\n"),
      /土台は 19、今は 20/u,
    );
  });

  it("名前を変えたファイルは、元の名前の例外を引き継ぐ。値は増やせない", () => {
    const moved = new Map([["a.ts", "old.ts"]]);
    assert.deepEqual(problemsOf(now, now, list({ "old.ts": 20 }), moved), []);
    assert.equal(problemsOf(now, now, list({ "old.ts": 19 }), moved).length, 1);
  });

  it("例外の無いファイルが上限を超えたら落とす", () => {
    assert.match(problemsOf(list({}), now, list({}), NONE).join("\n"), /15 以下に分ける/u);
  });

  it("例外のあるファイルがもっと複雑になったら、一覧の値でなくコードを直させる", () => {
    const problems = problemsOf(now, list({ "a.ts": 25 }), now, NONE);
    assert.deepEqual(problems, ["a.ts: 複雑度 25。20 以下に分ける"]);
  });

  it("直したのに残した例外と、実際より大きい値は落とす（空いた分だけ、また複雑にできるため）", () => {
    assert.match(problemsOf(now, list({}), now, NONE).join("\n"), /もう例外が要らない/u);
    assert.match(
      problemsOf(now, list({ "a.ts": 18 }), now, NONE).join("\n"),
      /18 に減った。.* 20 を下げる/u,
    );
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

describe("土台（readBase）", () => {
  const LIST = ".oxlint-complexity.json";
  const listOf = (path: string, max: number): string =>
    JSON.stringify({ overrides: [{ files: [path], rules: { complexity: ["error", { max }] } }] });
  const put = (name: string, text: string) => (dir: string) => writeFileSync(join(dir, name), text);

  /** 1 段を 1 つの commit にし、1 つめを origin/main とする。CI の check・Actions のほかの実行・手元の順に読む */
  const read = (steps: readonly ((dir: string) => void)[]) => {
    const dir = mkdtempSync(join(tmpdir(), "ratchet-git-"));
    const git = (...args: string[]): void => {
      const name = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
      const result = spawnSync("/usr/bin/git", [...name, ...args], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    };
    try {
      git("init", "-q");
      for (const [i, step] of steps.entries()) {
        step(dir);
        git("add", "-A");
        git("-c", "core.hooksPath=/dev/null", "commit", "-qm", "t");
        if (i === 0) git("update-ref", "refs/remotes/origin/main", "HEAD");
      }
      return [{ GITHUB_ACTIONS: "true", GITHUB_JOB: "check" }, { GITHUB_ACTIONS: "true" }, {}].map(
        (env) => readBase(env, dir),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("一覧は頭でなく土台の commit のものを読み、名前を変えたファイルを元の名前に結ぶ", () => {
    const bases = read([
      (dir) => {
        put("old.ts", "export const a = 1;\n".repeat(5))(dir);
        put(LIST, listOf("old.ts", 20))(dir);
      },
      (dir) => {
        renameSync(join(dir, "old.ts"), join(dir, "new.ts"));
        put(LIST, listOf("new.ts", 30))(dir);
      },
    ]);
    const base = { list: list({ "old.ts": 20 }), renamed: new Map([["new.ts", "old.ts"]]) };
    assert.deepEqual(bases, [base, base, base]);
  });

  it("HEAD^1 を土台にするのは CI の check だけ。ほかは、自分の前の commit で足した例外も増えたと見る", () => {
    const lists = read([
      put(LIST, listOf("a.ts", 20)),
      put(LIST, listOf("a.ts", 30)),
      put("b.ts", "1;\n"),
    ]).map((base) => base.list?.get("a.ts"));
    assert.deepEqual(lists, [30, 20, 20]);
  });

  it("土台に一覧が無ければ null", () => {
    const bases = read([put("a.ts", "1;\n"), put(LIST, listOf("a.ts", 20))]);
    assert.deepEqual(
      bases.map((base) => base.list),
      [null, null, null],
    );
  });
});
