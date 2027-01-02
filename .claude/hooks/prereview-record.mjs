#!/usr/bin/env node
// レビュー役（.claude/agents/factory-prereview.md）の返事を受け取り、合否と指摘を残す。SubagentStop と、PostToolUse の
// SubagentHandback で動く（返事の届き方が、呼び方で違う）。合否を実装したセッションに書かせないのは、自己申告にしないため。

import { currentBranch, git, record, saveVerdict } from "./findings.mjs";
import { isMain, readInput } from "./owner-guard.mjs";

/** ほかのリポジトリのレビュー役（prereview）と分ける。clone の並ぶスレッドでは、同じ名前の定義は片方しか使われない */
export const AGENT = "factory-prereview";
/** D1 に写した前の記録と同じ名前で数えるため、役の名前とは分ける */
export const RECORD_NAME = "prereview";
const VERDICT = /^prereview: verdict=(pass|stop) head=([0-9a-f]{40})$/u;

/**
 * @param {unknown} text
 * @returns {{ verdict: "pass" | "stop", head: string } | null} 最後の行が決まった形でなければ null
 */
export function parseVerdict(text) {
  if (typeof text !== "string") return null;
  const match = VERDICT.exec(text.trimEnd().split("\n").at(-1)?.trim() ?? "");
  if (match === null) return null;
  return { verdict: match[1] === "pass" ? "pass" : "stop", head: match[2] };
}

/** @param {any} input */
export function replyOf(input) {
  if (input?.agent_type !== AGENT) return null;
  if (input.hook_event_name === "SubagentStop") return input.last_assistant_message;
  return input.tool_name === "SubagentHandback" ? input.tool_input?.message : null;
}

/**
 * その commit を指すブランチ（今のブランチが指していれば、それ）。worktree で見せた差分も、そのブランチに残す
 * @param {string} dir
 * @param {string} sha
 */
export function branchAt(dir, sha) {
  const current = currentBranch(dir);
  const format = "--format=%(refname:lstrip=2)";
  const heads = (/** @type {string} */ relation) =>
    (git(dir, ["for-each-ref", relation, sha, format, "refs/heads/"]) ?? "").split("\n").filter(Boolean);
  const tips = heads("--points-at");
  // レビューの間に commit が足されると、見せた commit を指すブランチは無くなる
  const names = tips.length > 0 ? tips : heads("--contains");
  if (current !== null && names.includes(current)) return current;
  return names[0] ?? current;
}

/**
 * @param {any} input
 * @param {string} root
 */
export function handle(input, root) {
  const text = replyOf(input);
  const found = parseVerdict(text);
  if (found === null || git(root, ["cat-file", "-e", `${found.head}^{commit}`]) === null) return;
  saveVerdict(root, found.head, found.verdict);
  record(root, branchAt(root, found.head), { kind: "review", name: RECORD_NAME, ...found, output: text });
}

if (isMain(import.meta.url)) {
  try {
    handle(await readInput(), process.env.CLAUDE_PROJECT_DIR || process.cwd());
  } catch (error) {
    process.stderr.write(`prereview-record: 記録できなかった（${error?.message ?? error}）\n`);
  }
}
