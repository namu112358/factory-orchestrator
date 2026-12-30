/**
 * 手順書の比べの 1 回が使うフォルダを用意する部品。どの仕事の比べでも同じに使う（違うところは引数で受ける）。
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** PATH から探さない（PATH に置かれた別の git を動かさないため） */
export const GIT = "/usr/bin/git";

export const git = (repo: string, ...args: string[]): string =>
  execFileSync(GIT, ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 2 ** 28 });

type Start = {
  /** 中身を取り出す元のリポジトリ */
  from: string;
  commit: string;
  /** 回に見せるリポジトリの名前（owner/name） */
  repository: string;
};

/** 始めの commit の中身だけを、履歴の無い新しい git のリポジトリに置く */
export function placeRepository(dir: string, { from, commit, repository }: Start): void {
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const archive = join(dir, "start.tar");
  git(from, "archive", "--output", archive, commit);
  execFileSync("/usr/bin/tar", ["-xf", archive, "-C", repo]);
  const run = (...args: string[]) => execFileSync(GIT, ["-C", repo, ...args], { stdio: "ignore" });
  run("init", "--initial-branch", "main");
  run("remote", "add", "origin", `https://github.com/${repository}.git`);
  run("add", "--all", "--force");
  run(
    "-c",
    "user.name=trial",
    "-c",
    "user.email=trial@example.invalid",
    "commit",
    "--no-verify",
    "-m",
    "start",
  );
  run("tag", "start");
}

/** cli: gh と curl の代わりに答えるスクリプト。1 つのファイルだけを写すので、Node の組み込みのほかを読まないものにする */
export function placeTools(dir: string, cli: string): void {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  copyFileSync(cli, join(bin, "fake-cli.ts"));
  for (const tool of ["gh", "curl"]) {
    const line = `exec "${process.execPath}" --experimental-strip-types --no-warnings "${bin}/fake-cli.ts" ${tool} "$@"`;
    writeFileSync(join(bin, tool), `#!/bin/sh\n${line}\n`, { mode: 0o755 });
  }
}

export const changedIn = (repo: string): string[] =>
  git(repo, "diff", "--name-only", "start")
    .split("\n")
    .filter((line) => line !== "");
