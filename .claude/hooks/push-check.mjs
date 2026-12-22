#!/usr/bin/env node
// commit を送る前に、CI の check と同じ検査（typecheck・format:check・lint）を手元で流し、落ちたら送らせない。通ったら、
// レビュー役（.claude/agents/prereview.md）の合格がある commit かを見る。PreToolUse の Bash で動く。
// 突き返したものは記録し、push-report.mjs が PR に残す。
// 断り方（終了コード 2 と、理由の標準エラー）は https://code.claude.com/docs/en/hooks-reference による。
// テスト（pnpm test）は時間がかかるので流さず、CI に任せる。

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { currentBranch, git, record, storeDir, verdictOf } from "./findings.mjs";
import { isMain, readClaim, readInput, runCredential, sendsCommits, splitCommands } from "./owner-guard.mjs";

/** 流す順。lint は typecheck が書く型のファイル（wrangler types の worker-configuration.d.ts）が無いと落ちる */
export const CHECKS = ["typecheck", "format:check", "lint"];
/** 理由に載せる、出力の末尾の長さ */
export const TAIL_CHARS = 4_000;

export const NO_DEPS =
  "依存（node_modules）が無いので、push の前の検査を流せない。pnpm install を流してから、もう一度送る。";

/**
 * package.json のスクリプトを流す。pnpm を PATH から探さないよう、今の node の --run で流す
 * @param {string} script
 * @param {string} root
 * @returns {{ status: number | null, output: string }}
 */
export function runScript(script, root) {
  const result = spawnSync(process.execPath, ["--run", script], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    // CI の check と同じく、wrangler の利用の記録を Cloudflare へ送らない
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  const error = result.error ? `\n${result.error.message}` : "";
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}${error}` };
}

/**
 * @param {string} script
 * @param {string} output
 */
export function failReason(script, output) {
  const tail = output.length > TAIL_CHARS ? `…${output.slice(-TAIL_CHARS)}` : output;
  return `push の前の検査（pnpm run ${script}）が落ちた。直して commit してから、もう一度送る（フックを回り込まない）。\n${tail.trim()}`;
}

/**
 * commit を送る場所。前に付いた cd と git -C をたどる（worktree から送ると、フックの今の場所とずれる）。
 * シェルの完全な読み手ではないので、変数などで書いた場所は今の場所のままにする
 * @param {string} command
 * @param {string} cwd
 */
export function pushDir(command, cwd) {
  const move = (/** @type {string} */ from, /** @type {string} */ to) => {
    const next = resolve(from, to.replace(/^~(?=\/|$)/u, homedir()));
    return existsSync(next) ? next : from;
  };
  let dir = cwd;
  for (const words of splitCommands(command)) {
    if (words[0] === "cd" && words[1] !== undefined) dir = move(dir, words[1]);
    const at = words.indexOf("-C");
    if (words.includes("push") && at > 0 && words[at + 1] !== undefined) return move(dir, words[at + 1]);
  }
  return dir;
}

/** @param {string} sha */
const askReview = (sha) =>
  `commit ${sha.slice(0, 7)} に、レビュー役の合格が無い。Agent ツールで subagent_type が prereview のサブエージェントを呼び、作業ディレクトリ・目的（Issue の番号か、変更の目的）・向き先のブランチを渡す。差し戻されたら、直して commit し、もう一度見せる。合格の記録を自分で書かない（フックを回り込まない）。`;

/** @param {string} sha */
const fixReview = (sha) =>
  `commit ${sha.slice(0, 7)} は、レビュー役が差し戻した。止める指摘を直して commit し、もう一度レビュー役に見せてから送る（フックを回り込まない）。`;

/**
 * レビュー役の合否で、送ってよいか。もう origin にある commit は見ない（合格の記録は手元にしか無い）。
 * 係の回は、レビュー役を呼べなければ飛ばして進む決まり（docs/jobs/prereview.md）なので、記録が無いだけでは止めない
 * @param {string} dir
 * @param {boolean} inRun 係の回か
 * @returns {string | null} 断る理由
 */
export function reviewRefusal(dir, inRun) {
  const sha = git(dir, ["rev-parse", "HEAD"]);
  if (sha === null) return null;
  const verdict = verdictOf(dir, sha);
  if (verdict === "stop") return fixReview(sha);
  if (verdict === "pass" || inRun) return null;
  const pushed = git(dir, ["for-each-ref", "--count=1", "--contains", sha, "refs/remotes/origin/"]);
  return pushed === "" ? askReview(sha) : null;
}

/**
 * 送る場所が、このプロジェクトの worktree か。ほかのリポジトリの push に、このプロジェクトのレビューを求めない
 * @param {string} dir
 * @param {string} root
 */
const sameRepository = (dir, root) => {
  const store = storeDir(dir);
  return store !== null && store === storeDir(root);
};

/**
 * @param {string} dir
 * @param {{ script: string, output: string }} failed
 */
const saveFailure = (dir, { script, output }) =>
  record(dir, currentBranch(dir), {
    kind: "check",
    name: script,
    verdict: "stop",
    head: git(dir, ["rev-parse", "HEAD"]) ?? "",
    output,
  });

/**
 * @param {string} root
 * @param {typeof runScript} run
 * @returns {{ script: string, output: string } | null} 初めに落ちた検査
 */
function firstFailure(root, run) {
  for (const script of CHECKS) {
    const { status, output } = run(script, root);
    if (status !== 0) return { script, output };
  }
  return null;
}

/** 係の回か（`/claim` の答えがあるか） */
const isRun = () => runCredential(readClaim(process.env)) !== null;

/** @param {any} input */
const pushCommand = (input) => {
  const command = input?.tool_name === "Bash" ? input.tool_input?.command : undefined;
  return sendsCommits(command) ? command : null;
};

/**
 * フックの判定。commit を送らないコマンドでは、何も流さない。
 * @param {any} input フックの標準入力の JSON
 * @param {{ root?: string, run?: typeof runScript, exists?: (path: string) => boolean, inRun?: boolean }} deps
 * @returns {{ decision: "pass" | "deny", reason?: string }}
 */
export function decide(input, deps = {}) {
  const command = pushCommand(input);
  if (command === null) return { decision: "pass" };
  const root = deps.root || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const exists = deps.exists ?? existsSync;
  if (!exists(join(root, "node_modules"))) return { decision: "deny", reason: NO_DEPS };
  const dir = pushDir(command, input.cwd ?? root);
  const ours = sameRepository(dir, root);
  const failed = firstFailure(root, deps.run ?? runScript);
  if (failed !== null && ours) saveFailure(dir, failed);
  if (failed !== null) return { decision: "deny", reason: failReason(failed.script, failed.output) };
  const reason = ours ? reviewRefusal(dir, deps.inRun ?? isRun()) : null;
  return reason === null ? { decision: "pass" } : { decision: "deny", reason };
}

async function main() {
  const result = decide(await readInput());
  if (result.decision !== "deny") return 0;
  process.stderr.write(`${result.reason}\n`);
  return 2;
}

if (isMain(import.meta.url)) {
  const code = await main().catch((error) => {
    process.stderr.write(`push-check: 検査を流せなかったので通します（${error?.message ?? error}）\n`);
    return 0;
  });
  process.exit(code);
}
