/**
 * 実装の見本の採点。答えの作業場所を固め、見本のテストと「コマンド」の 4 つを流して分ける。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { Run } from "./bwrap.ts";
import { GIT } from "./place.ts";
import type { Sample } from "./workplace.ts";

export type Grade = {
  result: "passed" | "test-failed" | "check-failed";
  /** 落ちたコマンドと、その出力の終わり */
  failed: { command: string; output: string }[];
  /** 答えが変えたファイルのうち、検査を緩められるもの・外に出られないので入らない依存。人が見るための印で、合否には使わない */
  settings: string[];
};

const CHECKS = ["typecheck", "format:check", "lint", "test"];
const TAIL_CHARS = 4000;

/** 採点の 1 つのコマンドの時間切れ */
export const GRADE_TIMEOUT_MS = 20 * 60_000;

/** package.json の engines。古い Node ではこのリポジトリのテストが落ち、答えや見本のせいに見える */
const NODE_MAJOR = 26;

export function assertNode(version = process.versions.node): void {
  if (Number.parseInt(version, 10) < NODE_MAJOR)
    throw new Error(`Node ${NODE_MAJOR} 以上で流す（今は ${version}）`);
}

const SETTINGS = [
  /^(?:package|knip|\.fallowrc)\.json$/u,
  // 下のフォルダに置いても効く
  /(?:^|\/)\.(?:ox[\w-]+\.json|gitignore|prettierignore)$/u,
  /^(?:pnpm-[\w-]+\.yaml|sgconfig\.yml|\.dependency-cruiser\.cjs)$/u,
  /^(?:\.qlty|ast-grep|rule-packs)\//u,
  /^scripts\/(?:complexity-ratchet|debt-gate|qlty-smells)\.ts$/u,
  /(?:^|\/)(?:tsconfig[\w.]*\.json|vite(?:st)?\.config\.ts)$/u,
];

const NODE_TEST = ["node", "--experimental-strip-types", "--no-warnings", "--test"];
const VITEST = ["node_modules/.bin/vitest", "run"];

/** 置き場ごとの流し方（package.json の test:* と同じ） */
const RUNNERS: [RegExp, string[][]][] = [
  [/^test\/(?:core|hooks|scripts)\/[^/]+\.test\.ts$/u, [NODE_TEST]],
  [/^test\/built\/[^/]+\.test\.ts$/u, [["node", "--run", "build:console"], NODE_TEST]],
  [/^test\/worker\/.+\.test\.ts$/u, [VITEST]],
  [/^test\/console\/.+\.test\.tsx$/u, [[...VITEST, "-c", "console/vitest.config.ts"]]],
];

/** 見本のテストを流すコマンド。テストが読む台（`*.test.*` でないもの）は、置くだけで流さない */
export function testCommands(tests: readonly string[]): string[][] {
  const files = tests.filter((path) => /\.test\.[^/]+$/u.test(path));
  const stray = files.filter((path) => !RUNNERS.some(([place]) => place.test(path)));
  if (files.length === 0 || stray.length > 0)
    throw new Error(`流し方の分からない見本のテスト: ${stray.join("・") || "1 件も無い"}`);
  return RUNNERS.flatMap(([place, commands]) => {
    const own = files.filter((path) => place.test(path));
    if (own.length === 0) return [];
    return commands.map((command, i) =>
      i === commands.length - 1 ? [...command, ...own] : command,
    );
  });
}

/** 使う人の設定・フック・今の `GIT_*` を効かせない */
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "trial",
  GIT_AUTHOR_EMAIL: "trial@example.invalid",
  GIT_COMMITTER_NAME: "trial",
  GIT_COMMITTER_EMAIL: "trial@example.invalid",
};

/** 答えの作業フォルダが壊れていて、採点に取り込めない（commit の無い入れ子の git がある・フォルダが無いなど） */
export class BrokenAnswer extends Error {}

export type Paper = {
  /** 用意した作業場所（workplace.ts）。答えを書く側には渡さず、写しを渡す */
  base: string;
  /** 答えの作業フォルダ */
  answer: string;
  /** 見本の commit があるリポジトリ */
  from: string;
  sample: Sample;
};

/**
 * 答えを、base の写しの commit にする。答えの `.git` は、設定やフックで任意のコマンドを動かせるので使わない。依存も base のものを使う。
 * tests（見本のテスト）も git の索引の上で足す（答えがフォルダをシンボリックリンクに替えていても、リンクの先に書かない）
 */
function freeze(
  repo: string,
  { answer, from, sample }: Paper,
  tests: readonly string[],
): { changed: string[] } {
  const dir = join(repo, ".git");
  const run = (at: string, args: string[], input?: Buffer): string =>
    execFileSync(GIT, ["-C", at, `--git-dir=${dir}`, `--work-tree=${at}`, ...args], {
      env: { ...GIT_ENV, GIT_INDEX_FILE: join(dir, "answer-index") },
      encoding: "utf8",
      maxBuffer: 2 ** 28,
      ...(input === undefined ? {} : { input }),
    });
  run(repo, ["read-tree", "start"]);
  const deps = [":(exclude,glob)**/node_modules", ":(exclude,glob)**/node_modules/**"];
  try {
    run(answer, ["add", "--all", "--", ".", ...deps]);
  } catch (error) {
    throw new BrokenAnswer(String(error), { cause: error });
  }
  const tree = run(repo, ["write-tree"]).trim();
  const changed = run(repo, ["diff", "--name-only", "--no-renames", "-z", "start", tree]);
  for (const path of tests) {
    const content = execFileSync(GIT, ["-C", from, "cat-file", "blob", `${sample.after}:${path}`], {
      maxBuffer: 2 ** 28,
    });
    const blob = run(repo, ["hash-object", "-w", "--stdin"], content).trim();
    run(repo, ["update-index", "--add", "--replace", "--cacheinfo", `100644,${blob},${path}`]);
  }
  const graded = run(repo, ["write-tree"]).trim();
  const commit = run(repo, ["commit-tree", graded, "-p", "start", "-m", "answer"]).trim();
  execFileSync(GIT, ["-C", repo, "reset", "--hard", "--quiet", commit], { env: GIT_ENV });
  return { changed: changed.split("\0").filter((path) => path !== "") };
}

type Failed = Grade["failed"];

async function failures(
  run: Run,
  repo: string,
  commands: readonly (readonly string[])[],
): Promise<Failed> {
  const failed: Failed = [];
  for (const command of commands) {
    const { ok, output } = await run(repo, command);
    if (!ok) failed.push({ command: command.join(" "), output: output.slice(-TAIL_CHARS) });
  }
  return failed;
}

/** repo に、base の写しに答えを重ねた 1 つの commit を置く。見本のテストは入れない */
export function placeAnswer(repo: string, paper: Paper): { changed: string[] } {
  return copyAnswer(repo, paper, []);
}

function copyAnswer(repo: string, paper: Paper, tests: readonly string[]) {
  execFileSync("/usr/bin/cp", ["-a", "--reflink=auto", paper.base, repo]);
  return freeze(repo, paper, tests);
}

/** dir に、答えに tests を重ねた写しを作り、use が終わったら消す */
async function onCopy<T>(
  dir: string,
  paper: Paper,
  tests: readonly string[],
  use: (repo: string, changed: string[]) => Promise<T>,
): Promise<T> {
  const place = mkdtempSync(join(dir, "grade-"));
  const repo = join(place, "repo");
  try {
    const { changed } = copyAnswer(repo, paper, tests);
    return await use(repo, changed);
  } finally {
    rmSync(place, { recursive: true, force: true });
  }
}

/** 見本のテストだけを流し、落ちたコマンドを返す */
export const testFailures = (dir: string, paper: Paper, run: Run): Promise<Failed> =>
  onCopy(dir, paper, paper.sample.tests, (repo) =>
    failures(run, repo, testCommands(paper.sample.tests)),
  );

/**
 * 検査は、テストとは別の写しで流す（テストで動いた答えのコードが作業フォルダを書き換えて、検査を通すことがある）。見本のテストは重ねない
 * （答えが同じファイルに書いたテストの誤りが隠れ、そのテストだけが使う補助のファイルが、使われていないことになる）
 */
export async function gradeAnswer(dir: string, paper: Paper, run: Run): Promise<Grade> {
  const tests = await testFailures(dir, paper, run);
  return onCopy(dir, paper, [], async (repo, changed) => {
    const settings = changed.filter((path) => SETTINGS.some((place) => place.test(path)));
    if (tests.length > 0) return { result: "test-failed", failed: tests, settings };
    const checks = CHECKS.map((name) => ["node", "--run", name]);
    const failed = await failures(run, repo, checks);
    return { result: failed.length === 0 ? "passed" : "check-failed", failed, settings };
  });
}
