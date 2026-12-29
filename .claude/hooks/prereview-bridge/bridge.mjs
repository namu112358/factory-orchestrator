// リポジトリの .claude/settings.json のフックを、プロジェクトのクラウドのスレッドで代わりに動かすプラグイン。
// スレッドは、リポジトリの settings.json のフックを動かさない（https://code.claude.com/docs/en/claude-projects）。
// どのフックを動かすかは settings.json だけが持つ。リポジトリの外（claude.ai のアカウント）に置かれるので、ここから import しない。
// settings.json のコマンドをそのまま実行するので、動かすのは、オーケストレーターが入っていると確かめられたリポジトリだけ。

import { spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SETTINGS = ".claude/settings.json";
/** Worker に聞かずに動かすリポジトリ（FACTORY_WORKER_URL の無い環境でも、開発の検査を効かせるため） */
const OWN = "namu112358/factory-orchestrator";
/** 直の URL と、クラウドのセッションの代理越しの URL。別のホストの、同じ名前のリポジトリを動かさない */
const REMOTES = [
  /^(?:https:\/\/(?:[^@/?#\\]*@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])(?<name>[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u,
  /^http:\/\/(?:[^@/?#\\]*@)?127\.0\.0\.1:\d+\/git\/(?<name>[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u,
];
/** 積む PR のレビューでは、後ろに土台の commit が付くリポジトリがある */
const HEAD = /head=([0-9a-f]{40})(?: base=[0-9a-f]{40})?\s*$/u;
/** Worker の答えを覚えておく時間。確かめられなかったときも少し覚えるのは、道具を使うたびに待たせないため */
const KEEP_MS = { yes: 60 * 60_000, no: 10 * 60_000, unknown: 60_000 };
const ANSWER_FILE = "prereview-bridge.json";
const ASK_LIMIT_MS = 7_000;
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

/** @typedef {{ top: string, repository: string }} Clone */
/** @typedef {{ state: "yes" | "no" | "unknown", reason?: string }} Answer */
/** @typedef {(repository: string, env: Record<string, string | undefined>) => Answer} Ask */

/** @param {string} url */
export function repositoryOf(url) {
  for (const form of REMOTES) {
    const name = form.exec(url)?.groups?.name;
    if (name !== undefined) return name;
  }
  return null;
}

/**
 * @param {string} dir
 * @returns {Clone | null} dir が、settings.json のある GitHub の clone の中なら、その一番上
 */
export function cloneAt(dir) {
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top === null || !existsSync(join(top, SETTINGS))) return null;
  const repository = repositoryOf(git(top, ["remote", "get-url", "origin"]) ?? "");
  return repository === null ? null : { top, repository };
}

/**
 * スレッドは clone の 1 つ上で始まるので、すぐ下も探す
 * @param {string[]} starts
 * @returns {Clone[]} 今の場所に近い順
 */
function findClones(starts) {
  const found = new Map();
  for (const dir of starts.filter((start) => existsSync(start)).flatMap(withChildren)) {
    const clone = cloneAt(dir);
    if (clone !== null && !found.has(clone.top)) found.set(clone.top, clone);
  }
  return [...found.values()];
}

/** @param {Clone} clone */
const isOwn = ({ repository }) => repository.toLowerCase() === OWN;

/**
 * この出来事が、その clone のものか。ほかのリポジトリの決まりで、関係の無い操作を断らないため。
 * シェルは読まず、場所かリポジトリの名前が出てくるかだけを見る。OWN のフックは、送る場所を自分で見分けるので、いつも動かす
 * @param {any} input
 * @param {Clone} clone
 */
function concerns(input, clone) {
  if (isOwn(clone)) return true;
  const here = existsSync(input.cwd ?? "") ? git(input.cwd, ["rev-parse", "--show-toplevel"]) : null;
  if (here === clone.top) return true;
  const command = input.tool_input?.command;
  // 場所の分からない出来事（clone の外での、コマンドでない道具や Stop）は、どの clone のものでもありうる
  if (typeof command !== "string") return here === null;
  const names = [basename(clone.top), clone.repository.split("/")[1]];
  const words = command.toLowerCase().split(/[^\w.-]+/u);
  return names.some((name) => words.includes(name.toLowerCase()));
}

/**
 * @param {any} input
 * @param {Clone[]} clones
 * @param {string | null} head
 * @returns {Clone[]} フックを動かす候補。同じリポジトリの clone がいくつもあれば、近い 1 つ
 */
function candidates(input, clones, head) {
  if (head !== null) {
    const seen = clones.find(({ top }) => git(top, ["cat-file", "-e", `${head}^{commit}`]) !== null);
    return seen === undefined ? [] : [seen];
  }
  const picked = new Map();
  for (const clone of clones) {
    const key = clone.repository.toLowerCase();
    if (!picked.has(key) && concerns(input, clone)) picked.set(key, clone);
  }
  return [...picked.values()];
}

/** @type {Ask} */
function askWorker(repository, env) {
  const result = spawnSync(
    process.execPath,
    ["--no-warnings", join(import.meta.dirname, "installed.mjs"), repository],
    { encoding: "utf8", env: { ...env, NODE_USE_ENV_PROXY: "1" }, timeout: ASK_LIMIT_MS },
  );
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { state: "unknown", reason: `答えが無い（${result.error ?? result.stderr.trim()}）` };
  }
}

/**
 * @param {string} file
 * @param {string} key
 * @returns {Answer | null}
 */
function readAnswer(file, key) {
  try {
    const kept = JSON.parse(readFileSync(file, "utf8"));
    return kept.key === key && kept.until > Date.now() ? kept : null;
  } catch {
    return null;
  }
}

/**
 * 答えは clone の .git に置く（clone してきた中身には入りえない場所）
 * @param {Clone} clone
 * @param {Record<string, string | undefined>} env
 * @param {Ask} ask
 * @returns {Answer}
 */
function installed(clone, env, ask) {
  if (isOwn(clone)) return { state: "yes" };
  if (!env.FACTORY_WORKER_URL) return { state: "unknown", reason: "FACTORY_WORKER_URL が無い" };
  const file = join(cloneOf(clone.top) ?? clone.top, ANSWER_FILE);
  const key = `${env.FACTORY_WORKER_URL} ${clone.repository}`;
  const kept = readAnswer(file, key);
  if (kept !== null) return kept;
  const answer = ask(clone.repository, env);
  try {
    // 並んで動くフックが、書きかけを読まないようにする
    const until = Date.now() + KEEP_MS[answer.state];
    writeFileSync(`${file}.${process.pid}`, JSON.stringify({ ...answer, key, until }));
    renameSync(`${file}.${process.pid}`, file);
  } catch (error) {
    process.stderr.write(`prereview-bridge: 答えを覚えられなかった（${error}）\n`);
  }
  return answer;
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
  const subject = String(input[SUBJECTS.get(input.hook_event_name) ?? "tool_name"]);
  // 名前の並びか正規表現かの見分け方は https://code.claude.com/docs/en/hooks-reference による
  if (/^[\w\s,|-]+$/u.test(matcher)) return matcher.split(/[|,]/u).some((name) => name.trim() === subject);
  return new RegExp(matcher, "u").test(subject);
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
 * 終了コードでなく、標準出力の JSON で断る形
 * @param {string} stdout
 */
function saysDeny(stdout) {
  try {
    const { decision, hookSpecificOutput } = JSON.parse(stdout);
    return decision === "block" || hookSpecificOutput?.permissionDecision === "deny";
  } catch {
    return false;
  }
}

/**
 * @param {{ command: string, timeout?: number }} hook
 * @param {string} raw
 * @param {{ cwd: string, env: Record<string, string | undefined> }} place
 * @returns {{ code: number, stdout: string, denied: boolean }}
 */
function runHook({ command, timeout = DEFAULT_TIMEOUT }, raw, { cwd, env }) {
  const { status, error, stdout } = spawnSync("/bin/sh", ["-c", command], {
    cwd,
    env,
    encoding: "utf8",
    input: raw,
    stdio: ["pipe", "pipe", "inherit"],
    timeout: timeout * 1000,
  });
  if (status === null) process.stderr.write(`prereview-bridge: ${command} が終わらなかった（${error}）\n`);
  return { code: status === DENY ? DENY : 0, stdout, denied: status === DENY || saysDeny(stdout) };
}

/**
 * @param {Clone} clone
 * @param {string} raw
 * @param {any} input
 * @param {Record<string, string | undefined>} env
 * @returns {{ code: number, stdout: string, denied: boolean }} 断るフックがあれば、残りを動かさず、その答えだけ
 *   （JSON を 2 つ並べて出すと、Claude Code が読めずに通してしまう）
 */
function runHooks({ top }, raw, input, env) {
  const cwd = existsSync(input.cwd ?? "") ? input.cwd : top;
  const place = { cwd, env: { ...env, CLAUDE_PROJECT_DIR: top } };
  let stdout = "";
  for (const hook of hooksFor(top, input)) {
    const result = runHook(hook, raw, place);
    if (result.denied) return result;
    stdout += result.stdout;
  }
  return { code: 0, stdout, denied: false };
}

/**
 * 確かめられずに動かさなかったことを、push の前に Claude に伝える（終了コード 0 の標準エラーは、Claude に届かない）
 * @param {any} input
 * @param {string[]} skipped
 */
function notice(input, skipped) {
  if (skipped.length === 0) return "";
  const text = `prereview-bridge: オーケストレーターが入っているかを確かめられないので、settings.json のフックを動かしていません（レビュー役の合否も残らない）: ${skipped.join("、")}`;
  process.stderr.write(`${text}\n`);
  const pushes = input.hook_event_name === "PreToolUse" && /\bpush\b/u.test(String(input.tool_input?.command));
  if (!pushes) return "";
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text },
  });
}

/**
 * この出来事のフックがあり、リポジトリのフックとしては動かない clone
 * @param {any} input
 * @param {Record<string, string | undefined>} env
 */
function targets(input, env) {
  const head = headOf(input);
  const clones = findClones([input.cwd ?? "", env.CLAUDE_PROJECT_DIR ?? ""]);
  const found = candidates(input, clones, head);
  if (found.length === 0 && head !== null) {
    process.stderr.write(`prereview-bridge: ${head.slice(0, 7)} を持つ clone が見つからない\n`);
  }
  return found.filter(({ top }) => !runsRepositoryHooks(top, env) && hooksFor(top, input).length > 0);
}

/** @param {Clone} clone */
const explainDeny = ({ top }) =>
  process.stderr.write(
    `（断ったのは ${top} のフック。ほかのリポジトリの push なら、\`cd <場所> && git push\` だけを 1 つのコマンドで流す）\n`,
  );

/**
 * @param {string} raw フックの標準入力
 * @param {Record<string, string | undefined>} env
 * @param {Ask} ask
 * @returns {{ code: number, stdout: string }} 終了コードと、Claude Code に返す標準出力
 */
export function forward(raw, env = process.env, ask = askWorker) {
  const input = JSON.parse(raw);
  const found = targets(input, env).map((clone) => ({ clone, ...installed(clone, env, ask) }));
  let stdout = "";
  for (const { clone } of found.filter(({ state }) => state === "yes")) {
    const result = runHooks(clone, raw, input, env);
    if (result.denied) {
      explainDeny(clone);
      return result;
    }
    stdout += result.stdout;
  }
  const unknown = found.filter(({ state }) => state === "unknown");
  const skipped = unknown.map(({ clone, reason }) => `${clone.repository}（${reason}）`);
  return { code: 0, stdout: stdout || notice(input, skipped) };
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const { code, stdout } = forward(raw);
  process.stdout.write(stdout);
  process.exitCode = code;
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main().catch((error) => {
    process.stderr.write(`prereview-bridge: 渡せなかった（${error}）\n`);
  });
}
