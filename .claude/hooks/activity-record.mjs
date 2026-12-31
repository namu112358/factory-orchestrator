#!/usr/bin/env node
// サブエージェントの役（SubagentStop）と、Bash のコマンドの種類（PreToolUse）を、決まった一覧の語に直して手元に残す。
// PR のコメント（push-report.mjs）の元にする。残すのは種別・ID・語だけで、コマンドの本文・引数・パス・プロンプトは、
// ファイルにも標準エラーにも出さない（エラーの文には、入力の一部が入ることがある）。
// 語の一覧は受け口（src/ingest/core/findings.ts の WORDS）と同じにする。変えるときは、両方を同じ PR で直す。

import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";

import { currentBranch, logFile, loggedBranches, storeDir } from "./findings.mjs";
import { firstArg, isMain, readInput, runs } from "./owner-guard.mjs";

/** 突き返しの記録と分ける。壊れた行があっても、突き返しの記録を失わせないため */
const FOLDER = "activity";
const ID = /^[A-Za-z0-9_-]{1,64}$/u;

/** つないだコマンドは、この並びで先に当たった語にする。時間の大半を使うのは、ふつう並びの先のもの */
const KINDS = ["test", "check", "deps", "git"];
const OTHER = "other";
const ROLES = new Map([
  ["factory-prereview", "review"],
  ["factory-verify", "verify"],
  ["factory-classify", "classify"],
  ["factory-code", "code"],
]);
/** @type {Record<string, readonly string[]>} */
const WORDS = { agent: [...ROLES.values(), OTHER], bash: [...KINDS, OTHER] };

/** @typedef {{ kind: "agent" | "bash", id: string, word: string }} Activity */

/** 名前だけで種類の決まるコマンド */
const PROGRAMS = new Map([
  ["vitest", "test"],
  ["tsc", "check"],
  ["oxlint", "check"],
  ["oxfmt", "check"],
  ["knip", "check"],
  ["depcruise", "check"],
  ["fallow", "check"],
  ["qlty", "check"],
  ["actionlint", "check"],
  ["zizmor", "check"],
  ["gitleaks", "check"],
  ["git", "git"],
]);
/** package.json のスクリプトの名前（`:` の前） */
const SCRIPTS = new Map([
  ["test", "test"],
  ["coverage", "test"],
  ["typecheck", "check"],
  ["lint", "check"],
  ["format", "check"],
  ["debt", "check"],
]);
const INSTALLS = new Set(["install", "i", "ci", "add", "remove", "update", "dedupe"]);
const MANAGER_VALUE_OPTIONS = new Set(["-C", "--dir", "-F", "--filter", "--prefix"]);
const NODE_VALUE_OPTIONS = new Set(["--import", "--require", "-r"]);
/** 宣言した検査をまとめて流すスクリプト。テストも流す（AGENTS.md） */
const LOCAL_CI = /(?:^|\/)local-ci\/scripts\/run\.mjs$/u;

/** @param {string | undefined} name */
const scriptWord = (name) => SCRIPTS.get(name?.split(":")[0] ?? "");

/** @param {string[]} words */
function managerWord(words) {
  const at = firstArg(words, 1, MANAGER_VALUE_OPTIONS);
  const [action, ...rest] = at === -1 ? [] : words.slice(at);
  if (action === "run") return scriptWord(rest.find((word) => !word.startsWith("-")));
  if (action === "exec") return wordOf(rest.filter((word) => word !== "--"));
  // `pnpm test`・`pnpm vitest` のように、スクリプトもコマンドも名前だけで呼べる
  return INSTALLS.has(action) ? "deps" : (scriptWord(action) ?? wordOf([action, ...rest]));
}

/** @param {string[]} words */
function nodeWord(words) {
  const run = words.findIndex((word) => word === "--run" || word.startsWith("--run="));
  if (run !== -1) return scriptWord(words[run].split("=")[1] ?? words[run + 1]);
  if (words.includes("--test")) return "test";
  const script = words[firstArg(words, 1, NODE_VALUE_OPTIONS)];
  return LOCAL_CI.test(script ?? "") ? "test" : undefined;
}

/** @param {string[]} words */
const pipWord = (words) => (words[1] === "install" ? "deps" : undefined);

/** 引数まで見ないと種類の決まらないコマンド */
/** @type {Map<string, (words: string[]) => string | undefined>} */
const READERS = new Map([
  ["pnpm", managerWord],
  ["npm", managerWord],
  ["npx", (words) => wordOf(words.filter((word, i) => i > 0 && !word.startsWith("-")))],
  ["node", nodeWord],
  ["pip", pipWord],
  ["pip3", pipWord],
  ["ast-grep", (words) => (words[1] === "test" ? "test" : "check")],
]);

/**
 * 1 つの単純なコマンドの種類。一覧に無ければ undefined
 * @param {string[]} words
 * @returns {string | undefined}
 */
function wordOf(words) {
  const name = words[0]?.replace(/^.*\//u, "") ?? "";
  return PROGRAMS.get(name) ?? READERS.get(name)?.(words);
}

const NAMES = [...PROGRAMS.keys(), ...READERS.keys()];
/** @type {[string, Map<string, (words: string[]) => boolean>][]} */
const MATCHERS = KINDS.map((kind) => [
  kind,
  new Map(NAMES.map((name) => [name, (words) => wordOf(words) === kind])),
]);

const HEREDOC = /(?<!<)<<(?!<)-?\s*["'\\]?(?<tag>[\w-]+)/u;

/** 引用の外と、"…" の中の 1 語ずつの読み方。mark は、中と外を分ける印 */
const PLAIN = /\\[^]|'[^']*'|(?<comment>(?<![^\s;&|(])#[^\n]*)|(?<mark>\$?\(|[)"`])|[^]/uy;
/** `…` の中の注釈は、行の終わりでなくても、閉じる ` で終わる */
const TICKED = /\\[^]|'[^']*'|(?<comment>(?<![^\s;&|(`])#[^\n`]*)|(?<mark>\$?\(|[)"`])|[^]/uy;
const QUOTED = /\\[^]|(?<mark>\$\(|["`])|[^]/uy;
const CLOSERS = new Map([
  ["(", ")"],
  ["$(", ")"],
  ['"', '"'],
  ["`", "`"],
]);

/** @param {string[]} open 開いているものを閉じる印 */
function readerOf(open) {
  if (open.at(-1) === '"') return QUOTED;
  return open.includes("`") ? TICKED : PLAIN;
}

/**
 * @param {string[]} open
 * @param {string} mark
 */
function track(open, mark) {
  const closer = CLOSERS.get(mark);
  if (mark === open.at(-1)) open.pop();
  else if (closer !== undefined) open.push(closer);
}

/**
 * 引用の外の注釈を除く。残すと、注釈の中の `'` が引用の始まりと読まれ、後ろの行のコマンドを見落とす
 * @param {string} text
 */
function withoutComments(text) {
  /** @type {string[]} */
  const open = [];
  let kept = "";
  for (let at = 0; at < text.length; ) {
    const reader = readerOf(open);
    reader.lastIndex = at;
    const { 0: token, groups } = /** @type {RegExpExecArray} */ (reader.exec(text));
    at += token.length;
    if (!groups?.comment) kept += token;
    track(open, groups?.mark ?? "");
  }
  return kept;
}

/**
 * 動かない文（ヒアドキュメントの中身と、注釈）を除く。ファイルに書いた文の中の `pnpm test` を、テストと数えないため。
 * 閉じる行の無い `<<` は、計算（`$((1<<2))`）や文字列の中のものなので、後ろの行を捨てない
 * @param {string} command
 */
function runnable(command) {
  const lines = command.split("\n");
  const trimmed = lines.map((line) => line.trim());
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    const tag = trimmed[i].startsWith("#") ? undefined : HEREDOC.exec(lines[i])?.groups?.tag;
    if (tag !== undefined) i = Math.max(i, trimmed.indexOf(tag, i + 1));
  }
  return withoutComments(kept.join("\n"));
}

/**
 * コマンドの種類。いくつもつないだものは、KINDS の並びで先に当たった 1 語
 * @param {unknown} command
 */
export function commandWord(command) {
  if (typeof command !== "string") return OTHER;
  const text = runnable(command);
  return MATCHERS.find(([, byName]) => runs(text, byName, 0))?.[0] ?? OTHER;
}

/**
 * フックの入力から、残す 1 件を作る。残さないものは null
 * @param {any} input
 * @returns {Activity | null}
 */
export function activityOf(input) {
  const found = readKind(input);
  return isActivity(found) ? found : null;
}

/** @param {any} input */
function readKind(input) {
  if (input?.hook_event_name === "PreToolUse" && input.tool_name === "Bash") {
    return { kind: "bash", id: input.tool_use_id, word: commandWord(input.tool_input?.command) };
  }
  // 種類の名前が無いものは、Claude Code の内部のサブエージェント
  if (input?.hook_event_name !== "SubagentStop" || !input.agent_type) return null;
  return { kind: "agent", id: input.agent_id, word: ROLES.get(input.agent_type) ?? OTHER };
}

/**
 * @param {any} value
 * @returns {value is Activity}
 */
function isActivity(value) {
  const words = Object.hasOwn(WORDS, value?.kind) ? WORDS[value.kind] : [];
  return words.includes(value?.word) && typeof value.id === "string" && ID.test(value.id);
}

/**
 * @param {any} input
 * @param {string} root
 */
export function handle(input, root) {
  const activity = activityOf(input);
  if (activity === null) return;
  // worktree で動かしたものは、その worktree のブランチに残す
  const cwd = input.cwd ?? root;
  const store = storeDir(root);
  const dir = store !== null && storeDir(cwd) === store ? cwd : root;
  const branch = currentBranch(dir);
  const file = branch === null ? null : logFile(dir, branch, FOLDER);
  if (file === null) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(activity)}\n`);
}

/**
 * @param {string} line
 * @returns {Activity[]} 読めない行・一覧に無い語の行なら空
 */
function parseLine(line) {
  try {
    const value = JSON.parse(line);
    return isActivity(value) ? [{ kind: value.kind, id: value.id, word: value.word }] : [];
  } catch {
    return [];
  }
}

/**
 * @param {string} dir
 * @param {string} branch
 * @returns {Activity[]} 古い順。続きを頼まれたサブエージェントは何度も終わるので、同じ ID は初めの 1 件だけ
 */
export function activities(dir, branch) {
  const file = logFile(dir, branch, FOLDER);
  if (file === null) return [];
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const all = text.split("\n").flatMap(parseLine);
  return [...Map.groupBy(all, ({ kind, id }) => `${kind} ${id}`).values()].map(([first]) => first);
}

/** @param {string} dir */
export const activeBranches = (dir) => loggedBranches(dir, FOLDER);

/**
 * 最後に残した時刻（ms）。無ければ 0
 * @param {string} dir
 * @param {string} branch
 */
export function lastActiveAt(dir, branch) {
  const file = logFile(dir, branch, FOLDER);
  return (file && statSync(file, { throwIfNoEntry: false })?.mtimeMs) || 0;
}

if (isMain(import.meta.url)) {
  try {
    handle(await readInput(), process.env.CLAUDE_PROJECT_DIR || process.cwd());
  } catch {
    process.stderr.write("activity-record: 記録できなかった\n");
  }
}
