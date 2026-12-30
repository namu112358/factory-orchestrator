/**
 * 手順書の比べの 1 回が使うフォルダを用意する部品。どの仕事の比べでも同じに使う（違うところは引数で受ける）。
 */
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

const MCP = ".mcp.json";

/**
 * 解く回が commit して push できる git にする。push の行き先は、回のフォルダの中の bare リポジトリ（どこにも届かない）。
 *
 * Claude Code のサンドボックスは、作業フォルダの `.git/worktrees` と設定に書かせず、`.bashrc` や `.claude/commands` などの無いファイルに
 * 読めないものを重ねる。そのままでは負債の検査・`git add -A`・`oxfmt --check` が落ちるので、git の実体を作業フォルダの外に置き、重ねられる
 * ものを無視させ、`.mcp.json` は先に置く（採点は作業フォルダを直に読むので、ここで無視したファイルも採点に入る）
 */
export function placeGit(dir: string): string {
  const repo = join(dir, "repo");
  const real = join(dir, "git");
  const origin = join(dir, "origin.git");
  renameSync(join(repo, ".git"), real);
  writeFileSync(join(repo, ".git"), `gitdir: ${real}\n`);
  mkdirSync(join(real, "info"), { recursive: true });
  writeFileSync(join(real, "info", "exclude"), "/.*\n/.claude/*\n");
  if (!existsSync(join(repo, MCP))) writeFileSync(join(repo, MCP), '{ "mcpServers": {} }\n');
  execFileSync(GIT, ["init", "--quiet", "--bare", "--initial-branch", "main", origin]);
  git(repo, "remote", "set-url", "origin", origin);
  const start = "start^{commit}:refs/heads/main";
  git(repo, "-c", "push.negotiate=false", "push", "--quiet", "--no-verify", "origin", start);
  // 回のホームには、使う人の git の設定が無い（placeHome）
  git(repo, "config", "user.name", "trial");
  git(repo, "config", "user.email", "trial@example.invalid");
  return origin;
}

/**
 * 解き終わった作業フォルダから、答えでないものを除く。依存は採点では用意した場所（base）のものを使い、1 回ごとに 1 GB ほどあるので
 * 残さない
 */
export function clearPlaced(dir: string, base: string): void {
  const repo = join(dir, "repo");
  // 作業フォルダをリンクに替えた回では、先を消さない
  if (!existsSync(repo) || realpathSync(repo) !== repo) return;
  rmSync(join(repo, "node_modules"), { recursive: true, force: true });
  if (!existsSync(join(base, MCP))) rmSync(join(repo, MCP), { recursive: true, force: true });
}

/**
 * 回のシェルのホームと一時フォルダを、回のフォルダの中に置き、起こすときに足す環境変数を返す。サンドボックスは本物のホームに書かせないので、
 * wrangler と Qlty が控えを書けずに落ちる。使う人の git の設定（署名など）も、回の commit を落とす。Claude Code 自身は本物のホームのまま
 * 動かす（認証がある）。pnpm は、package.json の版をホームの下に取ってあるので、その場所だけは本物を指す
 */
export function placeHome(dir: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const real = env["HOME"] ?? "";
  const home = join(dir, "home");
  mkdirSync(home);
  const file = join(dir, "bin", "env.sh");
  const values = {
    HOME: home,
    TMPDIR: join(dir, "tmp"),
    // pnpm は、写した作業場所を入れ直しが要ると読むが、外に出られないので入れ直しは必ず落ちる
    pnpm_config_verify_deps_before_run: "false",
    XDG_DATA_HOME: env["XDG_DATA_HOME"] ?? join(real, ".local", "share"),
    COREPACK_HOME: env["COREPACK_HOME"] ?? join(real, ".cache", "node", "corepack"),
    ...(env["PNPM_HOME"] === undefined ? {} : { PNPM_HOME: env["PNPM_HOME"] }),
  };
  const lines = Object.entries(values).map(([name, value]) => `export ${name}="${value}"\n`);
  writeFileSync(file, lines.join(""));
  return { CLAUDE_ENV_FILE: file, CLAUDE_CODE_TMPDIR: join(dir, "tmp") };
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
