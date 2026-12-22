#!/usr/bin/env node
// commit を送る前に、CI の check と同じ検査（typecheck・format:check・lint）を手元で流し、落ちたら送らせない。PreToolUse の Bash で動く。
// レビュー役の合格は、git の pre-push フック（prereview-push.mjs）が見る。ここでは、それが入っていることだけを確かめる。
// 突き返したものは記録し、push-report.mjs が PR に残す。
// 断り方（終了コード 2 と、理由の標準エラー）は https://code.claude.com/docs/en/hooks-reference による。
// テスト（pnpm test）は時間がかかるので流さず、CI に任せる。

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { currentBranch, git, record, storeDir } from "./findings.mjs";
import { isCommitPush, isMain, readInput, sendsCommits, splitCommands } from "./owner-guard.mjs";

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
  let previous = cwd;
  for (const words of splitCommands(command)) {
    if (isCommitPush(words)) {
      const to = words[words.indexOf("-C") + 1];
      return words.includes("-C") && to !== undefined ? move(dir, to) : dir;
    }
    if (words[0] === "cd" && words[1] !== undefined) {
      const next = words[1] === "-" ? previous : move(dir, words[1]);
      previous = dir;
      dir = next;
    }
  }
  return dir;
}

export const HOOKS_PATH = ".claude/git-hooks";
const SET_UP = `レビュー役の合格を確かめる git の pre-push フックが入っていない。\`git config core.hooksPath ${HOOKS_PATH}\` を流してから送り直す（clone ごとに 1 回）。`;
const NO_VERIFY =
  "--no-verify は、レビュー役の合格の確かめを飛ばすので付けない。外してから送り直す（フックを回り込まない）。";

const OLD_TREE = `この worktree に ${HOOKS_PATH}/pre-push が無いので、レビュー役の合格を確かめられない。origin/main を取り込んでから送り直す。`;

/** git は、紛れない長さまで縮めた選択肢も受ける */
const SKIPS_HOOK = /(?:^|\s)--no-veri|core\.hooksPath=/iu;

/**
 * @param {string} command
 * @returns {boolean} git push の語に、フックを飛ばすものがあるか（commit の文に出てくるだけのものは見ない）
 */
const skipsHook = (command) =>
  splitCommands(command).some(
    (words) =>
      isCommitPush(words) && words.some((/** @type {string} */ word) => SKIPS_HOOK.test(word)),
  );

/**
 * git の pre-push フックが動くか。設定を自動で書かないのは、人が手元に入れたフックを黙って止めないため
 * @param {string} root 送る worktree の一番上
 * @param {string} command
 * @param {(path: string) => boolean} exists
 * @returns {string | null} 断る理由
 */
function gitHookRefusal(root, command, exists) {
  if (skipsHook(command)) return NO_VERIFY;
  // ファイルが無いと、git は何も言わずに飛ばす
  if (!exists(join(root, HOOKS_PATH, "pre-push"))) return OLD_TREE;
  return git(root, ["config", "--get", "core.hooksPath"]) === HOOKS_PATH ? null : SET_UP;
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
function saveFailure(dir, { script, output }) {
  const head = git(dir, ["rev-parse", "HEAD"]) ?? "";
  try {
    record(dir, currentBranch(dir), { kind: "check", name: script, verdict: "stop", head, output });
  } catch (error) {
    // 記録できなくても、断りは返す（ここで投げると、main が検査を流せなかったと見て通す）
    process.stderr.write(`push-check: 記録できなかった（${error}）\n`);
  }
}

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

/** @param {any} input */
const pushCommand = (input) => {
  const command = input?.tool_name === "Bash" ? input.tool_input?.command : undefined;
  return sendsCommits(command) ? command : null;
};

/**
 * フックの判定。commit を送らないコマンドでは、何も流さない。
 * @param {any} input フックの標準入力の JSON
 * @param {{ root?: string, run?: typeof runScript, exists?: (path: string) => boolean }} deps
 * @returns {{ decision: "pass" | "deny", reason?: string }}
 */
export function decide(input, deps = {}) {
  const command = pushCommand(input);
  if (command === null) return { decision: "pass" };
  const project = deps.root || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const dir = pushDir(command, input.cwd ?? project);
  const ours = sameRepository(dir, project);
  // worktree から送るなら、送る差分のある worktree で検査を流す
  const root = (ours ? git(dir, ["rev-parse", "--show-toplevel"]) : null) ?? project;
  const exists = deps.exists ?? existsSync;
  const refused = exists(join(root, "node_modules")) ? ours && gitHookRefusal(root, command, exists) : NO_DEPS;
  if (refused) return { decision: "deny", reason: refused };
  const failed = firstFailure(root, deps.run ?? runScript);
  if (failed === null) return { decision: "pass" };
  if (ours) saveFailure(dir, failed);
  return { decision: "deny", reason: failReason(failed.script, failed.output) };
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
