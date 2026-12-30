// リポジトリの .claude/settings.json のフックを、プロジェクトのクラウドのスレッドで代わりに動かすプラグイン。
// スレッドは、リポジトリの settings.json のフックを動かさない（https://code.claude.com/docs/en/claude-projects）。
// どのフックを動かすかは settings.json だけが持つ。リポジトリの外（claude.ai のアカウント）に置かれるので、ここから import しない。
// settings.json のコマンドをそのまま実行するので、動かすのは、オーケストレーターが入っていると確かめられたリポジトリだけ。

import { spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { candidates, findClones, git, isOwn, SETTINGS } from "./clones.mjs";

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
const UNSUPPORTED = ["args", "if", "async", "onFailure"];
/** 出力が多いだけで、断る答えを打ち切らない */
const MAX_OUTPUT = 64 * 1024 * 1024;

/** @typedef {import("./clones.mjs").Clone} Clone */
/** @typedef {{ state: "yes" | "no" | "unknown", reason?: string }} Answer */
/** @typedef {(repository: string, env: Record<string, string | undefined>) => Answer} Ask */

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
 * レビュー役が見た commit。それを持つ clone だけに記録するため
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

/** 名前の並びの matcher（ほかは正規表現。https://code.claude.com/docs/en/hooks-reference） */
const NAMES = /^[\w\s,-]*$/u;
/** 正規表現の matcher のうち、名前と `.*` を `|` で並べただけのものの、`.*` の間 */
const LITERAL = /^[\w-]*$/u;

/**
 * @param {string} subject
 * @param {string[]} parts 間に何が入ってもよい、順に出てくる語
 */
function hasInOrder(subject, parts) {
  let from = 0;
  for (const part of parts) {
    const at = subject.indexOf(part, from);
    if (at === -1) return false;
    from = at + part.length;
  }
  return true;
}

/**
 * settings.json の文字列から正規表現は作らない。読めない書き方なら、守りが抜けないよう、当たると見て動かす
 * @param {string | undefined} matcher
 * @param {any} input
 */
export function matches(matcher, input) {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  const subject = String(input[SUBJECTS.get(input.hook_event_name) ?? "tool_name"]);
  const forms = matcher.split("|").map((form) => form.split(".*"));
  const parts = forms.flat();
  if (parts.length === forms.length && parts.every((part) => NAMES.test(part))) {
    return matcher.split(/[|,]/u).some((name) => name.trim() === subject);
  }
  return !parts.every((part) => LITERAL.test(part)) || forms.some((form) => hasInOrder(subject, form));
}

/**
 * 条件（if）・引数（args）・待たない（async）・失敗したときの扱い（onFailure）を無視して動かすと、書いた人の意図と違う動きになる
 * @param {any} hook
 */
function canRun(hook) {
  const { type = "command" } = hook;
  if (type === "command" && UNSUPPORTED.every((key) => (hook[key] ?? false) === false)) return true;
  process.stderr.write(`prereview-bridge: 代わりに動かせない形のフック（${type}: ${hook.command}）\n`);
  return false;
}

/**
 * @param {string} root
 * @param {any} input
 * @returns {{ command: string, timeout?: number }[]}
 */
function hooksFor(root, input) {
  const { hooks } = JSON.parse(readFileSync(join(root, SETTINGS), "utf8"));
  return (hooks?.[input.hook_event_name] ?? []).flatMap((/** @type {any} */ group) =>
    matches(group.matcher, input) ? (group.hooks ?? []).filter(canRun) : [],
  );
}

/**
 * @param {string} text
 * @returns {any} JSON のオブジェクトでなければ null
 */
function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/**
 * 終了コードでなく、標準出力の JSON で断る形
 * @param {string} stdout
 */
function saysDeny(stdout) {
  const said = parseObject(stdout);
  return said?.decision === "block" || said?.hookSpecificOutput?.permissionDecision === "deny";
}

/**
 * プラグインの期限で打ち切られると、Claude Code は検査の途中でも道具を通すので、その前に断る。
 * 打ち切りは締め切りの時刻より 1 ミリ秒ほど早いことがあるので、時刻でなく、どちらの期限が効いたかで見る
 * @param {NodeJS.ErrnoException | undefined} error
 * @param {boolean} byDeadline フック自身の期限でなく、全体の締め切りが効いていたか
 */
const isCutOff = (error, byDeadline) =>
  error?.code === "ENOBUFS" || (error?.code === "ETIMEDOUT" && byDeadline);

/**
 * @param {{ command: string, timeout?: number }} hook
 * @param {string} raw
 * @param {{ cwd: string, env: Record<string, string | undefined>, until: number, guards: boolean }} place
 * @returns {{ code: number, stdout: string, denied: boolean }}
 */
function runHook({ command, timeout = DEFAULT_TIMEOUT }, raw, { cwd, env, until, guards }) {
  const own = timeout * 1000;
  const left = Math.max(1, until - Date.now());
  const { status, error, stdout = "", stderr = "" } = spawnSync("/bin/sh", ["-c", command], {
    cwd,
    env,
    encoding: "utf8",
    input: raw,
    timeout: Math.min(own, left),
    maxBuffer: MAX_OUTPUT,
  });
  // 引き継がせず、受けて書き出す。打ち切ったフックの子が残っても、標準エラーを開いたままにさせないため
  process.stderr.write(stderr);
  if (status === null) process.stderr.write(`prereview-bridge: ${command} が終わらなかった（${error}）\n`);
  const code = status === DENY || (guards && isCutOff(error, left <= own)) ? DENY : 0;
  return { code, stdout, denied: code === DENY || saysDeny(stdout) };
}

/**
 * @param {Record<string, unknown>[]} values
 * @returns {Record<string, unknown>} 後ろの値が先
 */
const overlay = (values) => Object.fromEntries(values.flatMap((value) => Object.entries(value)));

/**
 * フックごとの標準出力を 1 つにする。JSON を並べて出すと、Claude Code が読めずに、確認（ask）まで落とす
 * @param {string[]} outputs
 */
function merge(outputs) {
  const given = outputs.filter((output) => output.trim() !== "");
  if (given.length < 2) return given[0] ?? "";
  const parsed = given.map(parseObject).filter((value) => value !== null);
  if (parsed.length === 0) return given.join("");
  const specific = parsed.map((value) => value.hookSpecificOutput ?? {});
  const asks = specific.find((value) => value.permissionDecision === "ask");
  const context = specific.map((value) => value.additionalContext).filter(Boolean);
  const hookSpecificOutput = {
    ...overlay([...specific, asks ?? {}]),
    ...(context.length === 0 ? {} : { additionalContext: context.join("\n") }),
  };
  const all = overlay(parsed);
  return JSON.stringify(specific.some((value) => Object.keys(value).length > 0) ? { ...all, hookSpecificOutput } : all);
}

/**
 * @param {{ clone: Clone, hooks: { command: string, timeout?: number }[] }} target
 * @param {{ raw: string, input: any }} given
 * @param {Record<string, string | undefined>} env
 * @param {number} until 全体の締め切り（時刻）
 * @returns {{ code: number, stdout: string, denied: boolean }} 断るフックがあれば、残りを動かさず、その答えだけ
 */
function runHooks({ clone: { top }, hooks }, { raw, input }, env, until) {
  const cwd = existsSync(input.cwd ?? "") ? input.cwd : top;
  const guards = input.hook_event_name === "PreToolUse";
  const place = { cwd, env: { ...env, CLAUDE_PROJECT_DIR: top }, until, guards };
  const outputs = [];
  for (const hook of hooks) {
    const result = runHook(hook, raw, place);
    if (result.denied) {
      process.stderr.write(
        `（断ったのは ${top} のフック。ほかのリポジトリの push なら、\`cd <場所> && git push\` だけを 1 つのコマンドで流す）\n`,
      );
      return result;
    }
    outputs.push(result.stdout);
  }
  return { code: 0, stdout: merge(outputs), denied: false };
}

/**
 * 動かせなかったことを、push の前に Claude に伝える（終了コード 0 の標準エラーは、Claude に届かない）
 * @param {any} input
 * @param {string[]} skipped
 */
function notice(input, skipped) {
  if (skipped.length === 0) return "";
  const text = `prereview-bridge: 次のリポジトリの settings.json のフックを動かしていません（レビュー役の合否も残らない）: ${skipped.join("、")}`;
  process.stderr.write(`${text}\n`);
  const pushes = input.hook_event_name === "PreToolUse" && String(input.tool_input?.command).includes("push");
  if (!pushes) return "";
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text },
  });
}

/**
 * この出来事の相手の clone のうち、リポジトリのフックとしては動かないもの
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
  const native = env.CLAUDE_CODE_PROJECTS_SESSION !== "1" && cloneOf(env.CLAUDE_PROJECT_DIR ?? "") !== null;
  // ほかのリポジトリのフックは、リポジトリの中で始めた手元の端末などでは動かさない
  return found.filter((clone) => (isOwn(clone) ? !runsRepositoryHooks(clone.top, env) : !native));
}

/**
 * 1 つの clone の settings.json が壊れていても、ほかの clone のフックは動かす
 * @param {Clone} clone
 * @param {any} input
 * @param {Record<string, string | undefined>} env
 * @param {Ask} ask
 */
function plan(clone, input, env, ask) {
  /** @type {{ command: string, timeout?: number }[]} */
  let hooks = [];
  let broken;
  try {
    hooks = hooksFor(clone.top, input);
  } catch (error) {
    broken = `${SETTINGS} を読めない: ${error instanceof Error ? error.message : error}`;
  }
  if (hooks.length === 0 && broken === undefined) return { clone, hooks };
  const { state, reason } = installed(clone, env, ask);
  if (state === "yes") return { clone, hooks, skipped: broken };
  const why = `オーケストレーターが入っているかを確かめられない: ${reason}`;
  return { clone, hooks: [], skipped: state === "unknown" ? why : undefined };
}

/**
 * @param {string} raw フックの標準入力
 * @param {Record<string, string | undefined>} env
 * @param {Ask} ask
 * @param {number} limitMs 全体の締め切り（hooks.json の期限より短くする）
 * @returns {{ code: number, stdout: string }} 終了コードと、Claude Code に返す標準出力
 */
export function forward(raw, env = process.env, ask = askWorker, limitMs = Infinity) {
  const until = Date.now() + limitMs;
  const input = JSON.parse(raw);
  const plans = targets(input, env).map((clone) => plan(clone, input, env, ask));
  const outputs = [];
  for (const target of plans) {
    const result = runHooks(target, { raw, input }, env, until);
    if (result.denied) return result;
    outputs.push(result.stdout);
  }
  const skipped = plans.flatMap(({ clone, skipped: why }) => (why ? [`${clone.repository}（${why}）`] : []));
  return { code: 0, stdout: merge([...outputs, notice(input, skipped)]) };
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const { code, stdout } = forward(raw, process.env, askWorker, Number(process.argv[2]) * 1000);
  process.stdout.write(stdout);
  process.exitCode = code;
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main().catch((error) => {
    process.stderr.write(`prereview-bridge: 渡せなかった（${error}）\n`);
  });
}
