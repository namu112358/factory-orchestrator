#!/usr/bin/env node
// commit を送る前に、CI の check と同じ検査（typecheck・format:check・lint と、test:scripts・ワークフローを変えたときの zizmor）を手元で流し、落ちたら送らせない。PreToolUse の Bash で動く。
// レビュー役の合格は、git の pre-push フック（prereview-push.mjs）が見る。ここでは、それが入っていることだけを確かめる。
// 突き返したものと、検査ごとにかかった時間は記録し、push-report.mjs が PR に残す。
// 断り方（終了コード 2 と、理由の標準エラー）は https://code.claude.com/docs/en/hooks-reference による。
// 終わらなかったとき（時間切れ・例外）も断る。このプロセスごと落ちたときは、起動役の push-check.sh が断る。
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

/**
 * 検査の全部にかけてよい時間。settings.json の期限（300 秒）で打ち切られると、Claude Code は push を通すので、その前に自分で断る。
 * 環境変数は試験で短くするためで、延ばせない
 */
const LIMIT_MS = Math.min(270_000, Number(process.env.PUSH_CHECK_LIMIT_MS) || Infinity);

export const NO_DEPS =
  "依存（node_modules）が無いので、push の前の検査を流せない。pnpm install を流してから、もう一度送る。";

/**
 * package.json のスクリプトを流す。pnpm を PATH から探さないよう、今の node の --run で流す
 * @param {string} script
 * @param {string} root
 * @param {number} ms 待つ時間
 * @returns {{ status: number | null, output: string, timedOut?: boolean }}
 */
export function runScript(script, root, ms = LIMIT_MS) {
  const result = spawnSync(process.execPath, ["--run", script], {
    cwd: root,
    encoding: "utf8",
    // 0 は「待ち続ける」になる
    timeout: Math.max(1, Math.round(ms)),
    // spawnSync は、直に起こした子が終わるまで戻らない。node --run が合図を無視しても戻るようにする
    killSignal: "SIGKILL",
    // 時間切れで、node --run が起こした子（tsc など）も一緒に止めるために、別のプロセスグループにする
    detached: true,
    maxBuffer: 64 * 1024 * 1024,
    // CI の check と同じく、wrangler の利用の記録を Cloudflare へ送らない
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  const timedOut = result.error?.code === "ETIMEDOUT";
  // 出力が多すぎて止めたときも、子が残る
  if (result.error && result.pid > 0) killGroup(result.pid);
  const error = result.error ? `\n${result.error.message}` : "";
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}${error}`;
  // 打ち切るのと同時に、自分で 0 で終わることがある
  return timedOut ? { status: null, output, timedOut } : { status: result.status, output };
}

/** @param {number} pid */
function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // もう全部終わっている
  }
}

/**
 * @param {Pick<CheckRun, "script" | "output" | "timedOut">} failed
 * @param {readonly Pick<CheckRun, "script" | "ms">[]} runs 流した検査。期限は全部で分け合うので、遅いのは途中の検査とは限らない
 */
export function failReason({ script, output, timedOut }, runs) {
  const tail = output.length > TAIL_CHARS ? `…${output.slice(-TAIL_CHARS)}` : output;
  const times = runs.map((run) => `${run.script} ${(run.ms / 1000).toFixed(1)} 秒`).join("・");
  const what = timedOut
    ? `push の前の検査が時間切れになった（${Math.round(LIMIT_MS / 1000)} 秒。pnpm run ${script} の途中。かかった時間: ${times}）。確かめていない commit は送らない。長くかかった検査を pnpm run で手で流して、遅い原因を直してから`
    : `push の前の検査（pnpm run ${script}）が落ちた。直して commit してから`;
  return `${what}、もう一度送る（フックを回り込まない）。\n${tail.trim()}`;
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
 * @param {{ ours: boolean, root: string }} place
 * @param {string} command
 * @param {(path: string) => boolean} exists
 * @returns {string | null} 検査を流す前に断る理由
 */
function setupRefusal({ ours, root }, command, exists) {
  if (!exists(join(root, "node_modules"))) return NO_DEPS;
  return ours ? gitHookRefusal(root, command, exists) : null;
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
    // 記録できなくても、検査の答えは変えない（ここで投げると、通った検査まで断る）
    process.stderr.write(`push-check: 記録できなかった（${error}）\n`);
  }
}

/** @typedef {{ script: string, passed: boolean, output: string, timedOut?: boolean, ms: number, at: string }} CheckRun at は終わった時刻 */

/**
 * @param {string} root
 * @param {typeof runScript} run
 * @returns {CheckRun[]} 流した検査。落ちたら、そこで止める
 */
function runChecks(root, run) {
  const runs = [];
  for (const script of CHECKS) {
    const from = performance.now();
    // performance.now() は、このプロセスの始まりから数える
    const { status, output, timedOut } = run(script, root, LIMIT_MS - from);
    const passed = status === 0;
    const ms = Math.round(performance.now() - from);
    runs.push({ script, passed, output, timedOut, ms, at: new Date().toISOString() });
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
  return failed ? failReason(failed, runs) : null;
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
  const reason =
    setupRefusal(place, command, exists) ?? checkRefusal(place, run);
  return reason === null ? { decision: "pass" } : { decision: "deny", reason };
}

async function main() {
  const input = await readInput();
  const reason = refusalOf(input);
  if (reason === undefined) return 0;
  process.stderr.write(`${reason}\n`);
  return 2;
}

/**
 * @param {any} input
 * @returns {string | undefined} 断る理由。送るコマンドなら、判定の途中の例外でも断る
 */
function refusalOf(input) {
  if (pushCommand(input) === null) return undefined;
  try {
    return decide(input).reason;
  } catch (error) {
    return `push の前の検査を流せなかった（${error?.stack ?? error}）。確かめていない commit は送らない。原因を直してから、もう一度送る（フックを回り込まない）。`;
  }
}

if (isMain(import.meta.url)) process.exit(await main());
