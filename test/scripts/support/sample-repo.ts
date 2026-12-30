/**
 * 採点とモデルの比べのテストが使う、小さい見本のリポジトリ。
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import type { Run } from "../../../scripts/guide-trial/bwrap.ts";

export type Files = Record<string, string>;

export function tempFolder(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "guide-trial-test-")));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

export function setEnv(t: TestContext, values: Readonly<Record<string, string>>): void {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  Object.assign(process.env, values);
}

export function put(root: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

export const git = (repo: string, ...args: string[]): string =>
  execFileSync(
    "/usr/bin/git",
    ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();

export function commit(repo: string, files: Files): string {
  put(repo, files);
  git(repo, "add", "--all");
  git(repo, "commit", "--no-verify", "--quiet", "-m", "c");
  return git(repo, "rev-parse", "HEAD");
}

/** 見本の commit があるリポジトリ。fix は元の直し */
export function placeCommits(t: TestContext, start: Files, fix: Files) {
  const dir = tempFolder(t);
  const from = join(dir, "from");
  execFileSync("/usr/bin/git", ["init", "--quiet", from]);
  return { dir, from, before: commit(from, start), after: commit(from, fix) };
}

export const TEST = "test/core/add.test.ts";

export const adds = (sum: string): string =>
  `export const add = (a: number, b: number): number => ${sum};\n`;

/** lint は、BAD という名前のファイルがあれば落ちる */
export const SCRIPTS = {
  typecheck: "true",
  "format:check": "true",
  lint: "test ! -e BAD",
  test: "true",
};

/** 隔離せずに流す（中身はこのフォルダの見本だけ） */
export const runHere: Run = (repo, [, ...args]) =>
  new Promise((done) => {
    execFile(process.execPath, args, { cwd: repo, env: { PATH: "/usr/bin:/bin" } }, (error, out) =>
      done({ ok: error === null, output: out }),
    );
  });
