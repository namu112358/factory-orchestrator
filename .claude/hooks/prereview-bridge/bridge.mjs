// レビュー役の返事を、factory-orchestrator の .claude/hooks/prereview-record.mjs にそのまま渡すプラグイン。
// プロジェクトのクラウドのスレッドは、リポジトリの settings.json のフックを動かさない（https://code.claude.com/docs/en/claude-projects）。
// 合否の読み取りと記録はリポジトリ側だけが持つ。リポジトリの外（claude.ai のアカウント）に置かれるので、ここから import しない。

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const RECORDER = ".claude/hooks/prereview-record.mjs";
/** ほかのリポジトリに同じ名前のファイルがあっても、動かさない */
const REPOSITORY = /[/:]namu112358\/factory-orchestrator(?:\.git)?$/u;
const HEAD = /head=([0-9a-f]{40})\s*$/u;

/**
 * @param {string} dir
 * @param {string[]} args
 */
function git(dir, args) {
  const result = spawnSync("/usr/bin/git", args, { cwd: dir, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** @param {string} dir */
const withChildren = (dir) => [
  dir,
  ...readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? [join(dir, entry.name)] : [],
  ),
];

/**
 * @param {string} dir
 * @param {string} head
 * @returns {string | null} dir が、見せた commit を持つ clone の中なら、その一番上
 */
export function repositoryAt(dir, head) {
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top === null || !existsSync(join(top, RECORDER))) return null;
  if (!REPOSITORY.test(git(top, ["remote", "get-url", "origin"]) ?? "")) return null;
  return git(top, ["cat-file", "-e", `${head}^{commit}`]) === null ? null : top;
}

/**
 * スレッドは clone の 1 つ上で始まるので、すぐ下も探す
 * @param {string[]} starts
 * @param {string} head
 */
function findRepository(starts, head) {
  for (const dir of starts.filter((start) => existsSync(start)).flatMap(withChildren)) {
    const top = repositoryAt(dir, head);
    if (top !== null) return top;
  }
  return null;
}

/** @param {any} input */
export function headOf(input) {
  if (input.agent_type !== "prereview") return null;
  const text = input.last_assistant_message ?? input.tool_input?.message;
  return HEAD.exec(String(text))?.[1] ?? null;
}

/**
 * リポジトリのフックも動くセッションか（手元の端末や、リポジトリが 1 つのクラウドのセッション）
 * @param {string} root
 * @param {Record<string, string | undefined>} env
 */
const runsRepositoryHooks = (root, env) =>
  env.CLAUDE_CODE_PROJECTS_SESSION !== "1" &&
  existsSync(env.CLAUDE_PROJECT_DIR ?? "") &&
  realpathSync(env.CLAUDE_PROJECT_DIR ?? "") === realpathSync(root);

/**
 * @param {string} raw フックの標準入力
 * @param {Record<string, string | undefined>} env
 */
export function forward(raw, env = process.env) {
  const input = JSON.parse(raw);
  const head = headOf(input);
  if (head === null) return;
  const root = findRepository([input.cwd ?? "", env.CLAUDE_PROJECT_DIR ?? ""], head);
  if (root === null) {
    process.stderr.write(`prereview-bridge: ${head.slice(0, 7)} を持つ clone が見つからない\n`);
    return;
  }
  if (runsRepositoryHooks(root, env)) return;
  spawnSync(process.execPath, [join(root, RECORDER)], {
    cwd: root,
    input: raw,
    stdio: ["pipe", "ignore", "inherit"],
    env: { ...env, CLAUDE_PROJECT_DIR: root },
  });
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  forward(raw);
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main().catch((error) => {
    process.stderr.write(`prereview-bridge: 渡せなかった（${error}）\n`);
  });
}
