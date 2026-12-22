// push の前に手元で突き返されたもの（検査とレビュー）の記録。PR のコメント（push-report.mjs）の元にする。
// PR がまだ無いうちに突き返されることが多いので、手元に貯めておく。commit に入らず、worktree をまたいで同じ場所を
// 見られるよう、git の共通のディレクトリに置く。

import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

/** 1 件に残す長さ。検査は落ちた理由が末尾に、レビューは指摘が頭に出る */
const KEEP_CHARS = { check: 2_000, review: 8_000 };
/** URL は、Worker のホスト名や、合言葉を含む送り先のことがある */
const SECRET_NAME = /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|_URL$/iu;
/** これより短い値を伏せると、ふつうの語まで消える */
const MIN_SECRET_CHARS = 8;
const SHA = /^[0-9a-f]{40}$/u;

/**
 * @typedef {{ kind: "check" | "review", name: string, verdict: "stop" | "pass", head: string, at: string, output: string }} Finding
 */

/**
 * git の答え。失敗したら null。git は PATH から探さない（依存が置いた同じ名前のコマンドを動かさない）
 * @param {string} dir
 * @param {string[]} args
 */
export function git(dir, args) {
  const result = spawnSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** @param {string} dir */
export function storeDir(dir) {
  const common = git(dir, ["rev-parse", "--git-common-dir"]);
  return common === null ? null : join(resolve(dir, common), "push-check");
}

/** @param {string} dir */
export const currentBranch = (dir) => git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]);

/**
 * 公開の PR に載せてよい形にする（秘密の値・手元のパスを伏せる）
 * @param {string} text
 * @param {string} root
 * @param {Record<string, string | undefined>} env
 */
export function redact(text, root, env = process.env) {
  const hidden = Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && (value ?? "").length >= MIN_SECRET_CHARS)
    .map(([, value]) => value ?? "")
    // 長いものから伏せる。ほかの値の頭と同じ値を先に伏せると、残りが見える
    .toSorted((a, b) => b.length - a.length)
    .reduce((t, value) => t.replaceAll(value, "***"), stripVTControlCharacters(text));
  return hidden.replaceAll(root, ".").replaceAll(homedir(), "~");
}

/**
 * @param {string} dir
 * @param {string} branch
 */
const logFile = (dir, branch) => {
  const store = storeDir(dir);
  return store === null ? null : join(store, "log", `${encodeURIComponent(branch)}.jsonl`);
};

/**
 * @param {string} dir
 * @param {string} branch
 * @returns {Finding[]} 古い順
 */
export function findings(dir, branch) {
  const file = logFile(dir, branch);
  if (file === null) return [];
  try {
    const lines = readFileSync(file, "utf8").split("\n");
    return lines.filter((line) => line !== "").map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** @param {string} dir */
export function loggedBranches(dir) {
  const store = storeDir(dir);
  if (store === null) return [];
  try {
    return readdirSync(join(store, "log"))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => decodeURIComponent(name.slice(0, -".jsonl".length)));
  } catch {
    return [];
  }
}

/**
 * @param {string} dir
 * @param {string | null} branch
 * @param {Omit<Finding, "at">} finding
 */
export function record(dir, branch, finding) {
  const file = branch === null ? null : logFile(dir, branch);
  if (branch === null || file === null) return;
  // 伏せてから切る。先に切ると、途中で切れた秘密の値を見つけられない
  const text = redact(finding.output, git(dir, ["rev-parse", "--show-toplevel"]) ?? dir).trim();
  const keep = KEEP_CHARS[finding.kind];
  const output = finding.kind === "check" ? text.slice(-keep) : text.slice(0, keep);
  // 同じレビューの返事が 2 つのフック（SubagentStop と SubagentHandback）から届く
  const same = (/** @type {Finding} */ f) =>
    f.kind === "review" && f.head === finding.head && f.output === output;
  if (finding.kind === "review" && findings(dir, branch).some(same)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ ...finding, at: new Date().toISOString(), output })}\n`);
}

/**
 * @param {string} dir
 * @param {string} sha
 */
const verdictFile = (dir, sha) => {
  const store = storeDir(dir);
  return store === null || !SHA.test(sha) ? null : join(store, "reviews", sha);
};

/**
 * レビューの合否は commit ごとに残す。レビューの後に足した commit には効かない
 * @param {string} dir
 * @param {string} sha
 * @param {"pass" | "stop"} verdict
 */
export function saveVerdict(dir, sha, verdict) {
  const file = verdictFile(dir, sha);
  if (file === null) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${verdict}\n`);
}

/**
 * @param {string} dir
 * @param {string} sha
 * @returns {"pass" | "stop" | null}
 */
export function verdictOf(dir, sha) {
  const file = verdictFile(dir, sha);
  if (file === null) return null;
  try {
    const verdict = readFileSync(file, "utf8").trim();
    return verdict === "pass" || verdict === "stop" ? verdict : null;
  } catch {
    return null;
  }
}
