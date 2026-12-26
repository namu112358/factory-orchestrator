// リポジトリの .claude/settings.json のフックを、プロジェクトのクラウドのスレッドで代わりに動かすプラグイン。
// スレッドは、リポジトリの settings.json のフックを動かさない（https://code.claude.com/docs/en/claude-projects）。
// どのフックを動かすかは settings.json だけが持つ。リポジトリの外（claude.ai のアカウント）に置かれるので、ここから import しない。

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SETTINGS = ".claude/settings.json";
/** ほかのリポジトリの設定は動かさない */
const REPOSITORY = /[/:]namu112358\/factory-orchestrator(?:\.git)?$/u;
const HEAD = /head=([0-9a-f]{40})\s*$/u;
/** フックが道具の使用を断る終了コード（https://code.claude.com/docs/en/hooks-reference） */
const DENY = 2;
/** settings.json に期限が無いときの、Claude Code の既定（秒） */
const DEFAULT_TIMEOUT = 600;

/**
 * @param {string} dir
 * @param {string[]} args
 */
function git(dir, args) {
  const result = spawnSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * dir と、すぐ下の clone。道具を使うたびに走るので、clone でないディレクトリでは git を起こさない
 * @param {string} dir
 */
const withChildren = (dir) => [
  dir,
  ...readdirSync(dir)
    .map((name) => join(dir, name))
    .filter((child) => existsSync(join(child, ".git"))),
];

/**
 * @param {string} dir
 * @param {string | null} head
 * @returns {string | null} dir がこのリポジトリの clone の中（head があれば、その commit も持つ）なら、その一番上
 */
export function repositoryAt(dir, head) {
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top === null || !existsSync(join(top, SETTINGS))) return null;
  if (!REPOSITORY.test(git(top, ["remote", "get-url", "origin"]) ?? "")) return null;
  return head === null || git(top, ["cat-file", "-e", `${head}^{commit}`]) !== null ? top : null;
}

/**
 * スレッドは clone の 1 つ上で始まるので、すぐ下も探す
 * @param {string[]} starts
 * @param {string | null} head
 */
function findRepository(starts, head) {
  for (const dir of starts.filter((start) => existsSync(start)).flatMap(withChildren)) {
    const top = repositoryAt(dir, head);
    if (top !== null) return top;
  }
  return null;
}

/**
 * レビュー役が見た commit。同じリポジトリの clone がいくつもあるとき、見せた clone に記録するため
 * @param {any} input
 */
export function headOf(input) {
  if (input.agent_type !== "prereview") return null;
  const text = input.last_assistant_message ?? input.tool_input?.message;
  return HEAD.exec(String(text))?.[1] ?? null;
}

/** @param {string} dir */
function cloneOf(dir) {
  const common = existsSync(dir) ? git(dir, ["rev-parse", "--git-common-dir"]) : null;
  return common === null ? null : realpathSync(resolve(dir, common));
}

/**
 * リポジトリのフックも動くセッションか（手元の端末や、リポジトリが 1 つのクラウドのセッション）。
 * 作業の場所が worktree でも、始めた clone のフックが動く
 * @param {string} root
 * @param {Record<string, string | undefined>} env
 */
const runsRepositoryHooks = (root, env) =>
  env.CLAUDE_CODE_PROJECTS_SESSION !== "1" && cloneOf(env.CLAUDE_PROJECT_DIR ?? "") === cloneOf(root);

/** 道具のほかの出来事で、matcher が比べる入力の項目 */
const SUBJECTS = new Map([
  ["SubagentStop", "agent_type"],
  ["Notification", "notification_type"],
  ["SessionEnd", "reason"],
]);

/**
 * @param {string | undefined} matcher
 * @param {any} input
 */
function matches(matcher, input) {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  const subject = input[SUBJECTS.get(input.hook_event_name) ?? "tool_name"];
  return new RegExp(`^(?:${matcher})$`, "u").test(String(subject));
}

/**
 * @param {string} root
 * @param {any} input
 * @returns {{ command: string, timeout?: number }[]}
 */
function hooksFor(root, input) {
  const { hooks } = JSON.parse(readFileSync(join(root, SETTINGS), "utf8"));
  return (hooks?.[input.hook_event_name] ?? []).flatMap((/** @type {any} */ group) =>
    matches(group.matcher, input) ? group.hooks : [],
  );
}

/**
 * @param {{ command: string, timeout?: number }} hook
 * @param {string} raw
 * @param {{ cwd: string, env: Record<string, string | undefined> }} place
 * @returns {boolean} 断ったか
 */
function denies({ command, timeout = DEFAULT_TIMEOUT }, raw, { cwd, env }) {
  const { status, error } = spawnSync("/bin/sh", ["-c", command], {
    cwd,
    env,
    input: raw,
    stdio: ["pipe", "inherit", "inherit"],
    timeout: timeout * 1000,
  });
  if (status === null) process.stderr.write(`prereview-bridge: ${command} が終わらなかった（${error}）\n`);
  return status === DENY;
}

/**
 * @param {string} raw フックの標準入力
 * @param {Record<string, string | undefined>} env
 * @returns {number} 終了コード（断るフックがあれば、残りを動かさずに断る）
 */
export function forward(raw, env = process.env) {
  const input = JSON.parse(raw);
  const cwd = input.cwd ?? "";
  const head = headOf(input);
  const root = findRepository([cwd, env.CLAUDE_PROJECT_DIR ?? ""], head);
  if (root === null && head !== null) {
    process.stderr.write(`prereview-bridge: ${head.slice(0, 7)} を持つ clone が見つからない\n`);
  }
  if (root === null || runsRepositoryHooks(root, env)) return 0;
  const place = { cwd: existsSync(cwd) ? cwd : root, env: { ...env, CLAUDE_PROJECT_DIR: root } };
  if (!hooksFor(root, input).some((hook) => denies(hook, raw, place))) return 0;
  process.stderr.write(
    `（断ったのは ${root} のフック。ほかのリポジトリの push なら、\`cd <場所> && git push\` だけを 1 つのコマンドで流す）\n`,
  );
  return DENY;
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  process.exitCode = forward(raw);
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main().catch((error) => {
    process.stderr.write(`prereview-bridge: 渡せなかった（${error}）\n`);
  });
}
