#!/usr/bin/env node
// commit を送る前に、CI の check と同じ検査（typecheck・format:check・lint と、test:scripts・ワークフローを変えたときの zizmor）を手元で流し、落ちたら送らせない。PreToolUse の Bash で動く。
// 突き返したものと、検査ごとにかかった時間は記録し、push-report.mjs が PR に残す。
// 断り方（終了コード 2 と、理由の標準エラー）は https://code.claude.com/docs/en/hooks-reference による。
// テストは、数秒で済み、CI でよく落ちていた test:scripts だけを流し、ほかは CI に任せる（待つ時間のほうが長くなるため）。

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { currentBranch, git, record, storeDir } from "./findings.mjs";
import { isCommitPush, isMain, readInput, sendsCommits, splitCommands } from "./owner-guard.mjs";
import { repositoryAt } from "./push-report.mjs";

/** 流す順。lint は typecheck が書く型のファイル（wrangler types の worker-configuration.d.ts）が無いと落ちる */
export const CHECKS = ["typecheck", "format:check", "lint", "test:scripts", "lint:workflows"];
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
 * @param {string} from
 * @param {string | undefined} to
 */
function move(from, to) {
  if (to === undefined) return from;
  const next = resolve(from, to.replace(/^~(?=\/|$)/u, homedir()));
  return existsSync(next) ? next : from;
}

/** @param {string[]} words */
const gitDirOf = (words) => (words.includes("-C") ? words[words.indexOf("-C") + 1] : undefined);

/**
 * commit を送る場所。前に付いた cd と git -C をたどる（worktree から送ると、フックの今の場所とずれる）。
 * シェルの完全な読み手ではないので、変数などで書いた場所は今の場所のままにする
 * @param {string} command
 * @param {string} cwd
 */
export function pushDir(command, cwd) {
  let dir = cwd;
  let previous = cwd;
  for (const words of splitCommands(command)) {
    if (isCommitPush(words)) return move(dir, gitDirOf(words));
    if (words[0] !== "cd") continue;
    const next = words[1] === "-" ? previous : move(dir, words[1]);
    previous = dir;
    dir = next;
  }
  return dir;
}

/**
 * 送る場所が、このプロジェクトの worktree か。ほかのリポジトリの push を、このプロジェクトの記録に入れない
 * @param {string} dir
 * @param {string} root
 */
const sameRepository = (dir, root) => {
  const store = storeDir(dir);
  return store !== null && store === storeDir(root);
};

/** 送る場所を確かに読める、ただの push（前に付くのは cd が 1 つまで） */
const PLAIN_PUSH =
  /^\s*(?:cd (?<cd>[\w./][\w./-]*) && )?git (?:-C (?<at>[\w./][\w./-]*) )?push(?: [\w./:+=-]+)*\s*$/u;

/**
 * 確かに、ほかのリポジトリの push か。ほかのリポジトリの push に、このプロジェクトの検査を求めない。
 * 決まった形だけを受けるのは、シェルを読み違えて、このリポジトリの push を検査なしで通さないため。
 * origin で比べるのは、このリポジトリの 2 つめの clone を見送らないため
 * @param {string} command
 * @param {string} cwd
 * @param {string} project
 */
function isForeignPush(command, cwd, project) {
  const plain = PLAIN_PUSH.exec(command)?.groups;
  if (plain === undefined) return false;
  const dir = resolve(cwd, plain.cd ?? ".", plain.at ?? ".");
  if (!existsSync(dir)) return false;
  const [there, here] = [dir, project].map((place) => repositoryAt(place)?.path.toLowerCase());
  return there !== undefined && here !== undefined && there !== here;
}

/**
 * @param {string} dir
 * @param {readonly CheckRun[]} runs
 */
function saveRuns(dir, runs) {
  const head = git(dir, ["rev-parse", "HEAD"]) ?? "";
  const branch = currentBranch(dir);
  try {
    for (const { script, passed, output, ms, at } of runs) {
      const verdict = passed ? "pass" : "stop";
      if (!passed) record(dir, branch, { kind: "check", name: script, verdict, head, output });
      record(dir, branch, { kind: "time", name: script, verdict, head, output: "", ms, at });
    }
  } catch (error) {
    // 記録できなくても、検査の答えは変えない（ここで投げると、main が検査を流せなかったと見て通す）
    process.stderr.write(`push-check: 記録できなかった（${error}）\n`);
  }
}

/** @typedef {{ script: string, passed: boolean, output: string, ms: number, at: string }} CheckRun at は終わった時刻 */

/**
 * @param {string} root
 * @param {typeof runScript} run
 * @returns {CheckRun[]} 流した検査。落ちたら、そこで止める
 */
function runChecks(root, run) {
  const runs = [];
  for (const script of CHECKS) {
    const from = performance.now();
    const { status, output } = run(script, root);
    const passed = status === 0;
    const ms = Math.round(performance.now() - from);
    runs.push({ script, passed, output, ms, at: new Date().toISOString() });
    if (!passed) break;
  }
  return runs;
}

/** @param {any} input */
const pushCommand = (input) => {
  const command = input?.tool_name === "Bash" ? input.tool_input?.command : undefined;
  return sendsCommits(command) ? command : null;
};

/**
 * 検査を流す場所。worktree から送るなら、送る差分のある worktree
 * @param {string} command
 * @param {string} cwd
 * @param {string} project
 */
function placeOf(command, cwd, project) {
  const dir = pushDir(command, cwd);
  const ours = sameRepository(dir, project);
  const top = ours ? git(dir, ["rev-parse", "--show-toplevel"]) : null;
  return { dir, ours, root: top ?? project };
}

/**
 * @param {{ dir: string, ours: boolean, root: string }} place
 * @param {typeof runScript} run
 * @returns {string | null} 断る理由
 */
function checkRefusal({ dir, ours, root }, run) {
  const runs = runChecks(root, run);
  if (ours) saveRuns(dir, runs);
  const failed = runs.find(({ passed }) => !passed);
  return failed ? failReason(failed.script, failed.output) : null;
}

/**
 * フックの判定。commit を送らないコマンドでは、何も流さない。
 * @param {any} input フックの標準入力の JSON
 * @param {{ root?: string, run?: typeof runScript, exists?: (path: string) => boolean }} deps
 * @returns {{ decision: "pass" | "deny", reason?: string }}
 */
export function decide(input, { root, run = runScript, exists = existsSync } = {}) {
  const command = pushCommand(input);
  if (command === null) return { decision: "pass" };
  const project = root || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const cwd = input.cwd ?? project;
  if (isForeignPush(command, cwd, project)) return { decision: "pass" };
  const place = placeOf(command, cwd, project);
  const reason = exists(join(place.root, "node_modules")) ? checkRefusal(place, run) : NO_DEPS;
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
