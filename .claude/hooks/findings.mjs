// push の前に手元で突き返されたもの（検査とレビュー）と、検査にかかった時間の記録。PR のコメント（push-report.mjs）の元にする。
// PR がまだ無いうちに突き返されることが多いので、手元に貯めておく。commit に入らず、worktree をまたいで同じ場所を
// 見られるよう、git の共通のディレクトリに置く。

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { readClaim } from "./owner-guard.mjs";

/** 1 件に残す長さ。検査は落ちた理由が末尾に、レビューは指摘が頭に出る */
const KEEP_CHARS = { check: 2_000, review: 8_000, time: 0 };
/** ID は秘密ではないが、セッションやアカウントを公開の PR に出さない。URL は、Worker のホスト名や、合言葉を含む送り先のことがあるので、ホスト名だけの表記も伏せる */
const SECRET_SUFFIX = /_(?:URL|ID|UUID|OWNER|PAT)$/iu;
/** AUTHOR（git の書き手の名前）は外し、AUTHORIZATION は入れる */
const SECRET_WORD = /TOKEN|KEY|SECRET|PASS|CREDENTIAL|AUTH(?!OR)|AUTHORIZ|WEBHOOK|DSN|PROXY|EMAIL/iu;
/** これより短い値を伏せると、ふつうの語まで消える */
const MIN_SECRET_CHARS = 8;
const SHA = /^[0-9a-f]{40}$/u;

/**
 * kind が time のものは、検査を 1 回流した時間（ms。通ったときも残す）。突き返しの中身は、check のほうに残す
 * @typedef {{ kind: "check" | "review" | "time", name: string, verdict: "stop" | "pass", head: string, at: string, output: string, ms?: number }} Finding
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
  // 主の checkout をシンボリックリンク越しに開いても、worktree と同じ場所になるようにする
  return common === null ? null : join(realpathSync(resolve(dir, common)), "push-check");
}

/** @param {string} dir */
export const currentBranch = (dir) => git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]);

/**
 * 記録の置き場（clone）の名前。無ければ決める
 * @param {string} dir
 */
export function storeId(dir) {
  const store = storeDir(dir);
  if (store === null) return null;
  const file = join(store, "id");
  try {
    return readFileSync(file, "utf8");
  } catch {
    mkdirSync(store, { recursive: true });
    writeFileSync(file, randomUUID());
    return readFileSync(file, "utf8");
  }
}

/** @param {string} value */
const withParts = (value) => {
  if (!URL.canParse(value)) return [value];
  const { hostname, username, password } = new URL(value);
  return [value, hostname, username, password];
};

/** @param {Record<string, string | undefined>} env */
function secretsOf(env) {
  const named = Object.entries(env).filter(([name]) => SECRET_WORD.test(name) || SECRET_SUFFIX.test(name));
  // AI の回の合言葉は、環境変数でなくファイルにある
  const values = [...named.map(([, value]) => value ?? ""), String(readClaim(env)?.token ?? "")];
  return values.flatMap(withParts).filter((value) => value.length >= MIN_SECRET_CHARS);
}

/**
 * 公開の PR に載せてよい形にする（秘密の値・手元のパスを伏せる）
 * @param {string} text
 * @param {string} root
 * @param {Record<string, string | undefined>} env
 */
export function redact(text, root, env = process.env) {
  const hidden = secretsOf(env)
    // 長いものから伏せる。ほかの値の頭と同じ値を先に伏せると、残りが見える
    .toSorted((a, b) => b.length - a.length)
    .reduce((t, value) => t.replaceAll(value, "***"), stripVTControlCharacters(text));
  return hidden.replaceAll(root, ".").replaceAll(homedir(), "~");
}

/**
 * worktree の道を消す。レビュー役の返事には、見せた worktree の道が入ることがある
 * @param {string} dir
 * @param {string} text
 */
function withoutTrees(dir, text) {
  const list = git(dir, ["worktree", "list", "--porcelain"]) ?? "";
  const trees = [...list.matchAll(/^worktree (.+)$/gmu)].map((m) => m[1]);
  return trees
    .toSorted((a, b) => b.length - a.length)
    .reduce((t, tree) => t.replaceAll(tree, "."), text);
}

/**
 * @param {string} dir
 * @param {string} branch
 * @param {string} [folder] 記録の種類ごとのフォルダ
 */
export const logFile = (dir, branch, folder = "log") => {
  const store = storeDir(dir);
  return store === null ? null : join(store, folder, `${encodeURIComponent(branch)}.jsonl`);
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

/**
 * @param {string} dir
 * @param {string} [folder] 記録の種類ごとのフォルダ
 */
export function loggedBranches(dir, folder = "log") {
  const store = storeDir(dir);
  if (store === null) return [];
  try {
    return readdirSync(join(store, folder))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => decodeURIComponent(name.slice(0, -".jsonl".length)));
  } catch {
    return [];
  }
}

/**
 * @param {string} dir
 * @param {string | null} branch
 * @param {Omit<Finding, "at"> & { at?: string }} finding at は、後からまとめて残すときだけ渡す（無ければ今）
 */
export function record(dir, branch, finding) {
  const file = branch === null ? null : logFile(dir, branch);
  if (branch === null || file === null) return;
  // 伏せてから切る。先に切ると、途中で切れた秘密の値を見つけられない
  const text = redact(withoutTrees(dir, finding.output), git(dir, ["rev-parse", "--show-toplevel"]) ?? dir).trim();
  const keep = KEEP_CHARS[finding.kind];
  const output = finding.kind === "check" ? text.slice(-keep) : text.slice(0, keep);
  // 同じレビューの返事が 2 つのフック（SubagentStop と SubagentHandback）から届く
  const keyOf = (/** @type {Omit<Finding, "at">} */ f) => JSON.stringify([f.kind, f.name, f.head, f.output]);
  const key = keyOf({ ...finding, output });
  const same = (/** @type {Finding} */ f) => keyOf(f) === key;
  if (finding.kind === "review" && findings(dir, branch).some(same)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...finding, output })}\n`);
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
