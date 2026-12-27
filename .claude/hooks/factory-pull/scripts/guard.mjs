// gh で PR を作る前に止め、bot の名前で作るスクリプトへ案内する。
// 守りではなく案内なので、シェルを完全には読まない（回り込めても、作者が人になるだけ）。
// 断り方（終了コード 2 と、理由の標準エラー）は https://code.claude.com/docs/en/hooks-reference による。

import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { ghAllowed } from "./fallback.mjs";

/**
 * AI の回か（`/claim` の答えを置いてあるか）。回の PR の作り方は指示文が決める。
 * だれでも書ける場所なので、ほかの利用者が置いたファイル・シンボリックリンクは見ない
 * @param {Record<string, string | undefined>} env 試験は FACTORY_CLAIM_FILE で替える
 */
function isClaimed(env) {
  const file = env.FACTORY_CLAIM_FILE || join(tmpdir(), "claim.json");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  return stat !== undefined && stat.isFile() && stat.uid === process.getuid?.();
}
/** コマンドの頭。文の中に出てくるだけのものを止めない */
const START = String.raw`(?:^|[;&|(\n])[ \t]*(?:\w+=\S*\s+)*gh\s+`;
const PR_CREATE = new RegExp(String.raw`${START}pr\s+(?:create|new)\b`, "u");
const API_PULLS = new RegExp(
  String.raw`${START}api\s(?<rest>[^;&|\n]*\brepos/[^/\s]+/[^/\s]+/pulls(?=["'\s]|$)[^;&|\n]*)`,
  "u",
);
const READS = /(?:-X|--method)[\s=]*GET\b/iu;
const WRITES = /(?:-X|--method)[\s=]*POST\b|\s(?:-f|-F|--field|--raw-field|--input)\b/iu;

const HEREDOC = /(?<!<)<<-?\s*(?<quote>["']?)(?<end>\w+)\k<quote>/u;

/**
 * ヒアドキュメントの中身（PR の本文や手順書）を除く
 * @param {string} command
 */
function withoutHeredocs(command) {
  /** @type {string | undefined} */
  let end;
  const kept = [];
  for (const line of command.split("\n")) {
    if (end === undefined) {
      kept.push(line);
      end = HEREDOC.exec(line)?.groups?.end;
    } else if (line.trim() === end) end = undefined;
  }
  return kept.join("\n");
}

/** @param {any} input */
export function createsPull(input) {
  if (input.tool_name !== "Bash") return String(input.tool_name).endsWith("__create_pull_request");
  // 行の継ぎ目をつなぐ
  const command = withoutHeredocs(String(input.tool_input?.command ?? "")).replaceAll("\\\n", " ");
  if (PR_CREATE.test(command)) return true;
  const rest = API_PULLS.exec(command)?.groups?.rest;
  return rest !== undefined && WRITES.test(` ${rest}`) && !READS.test(rest);
}

/**
 * @param {any} input フックの標準入力の JSON
 * @param {{ env: Record<string, string | undefined>, now: number, claimed: boolean }} place
 * @returns {string | null} 断る理由
 */
export function refusal(input, { env, now, claimed }) {
  if (!env.FACTORY_WORKER_URL || claimed) return null;
  if (!createsPull(input) || ghAllowed(env, now)) return null;
  const script = join(import.meta.dirname, "open-pull.mjs");
  return `PR は、オーケストレーターの bot の名前で作る（人の名前で作ると、頼んだ本人がその PR を Approve できなくなる）。push した後に、clone の中で次を流す:
NODE_USE_ENV_PROXY=1 node "${script}" --title "<題>" --body-file <一時のディレクトリの本文のファイル> [--base <ブランチ>]
作れない環境なら、スクリプトがそう答え、その後は gh で作れる。`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    const input = JSON.parse(await text(process.stdin));
    const place = { env: process.env, now: Date.now(), claimed: isClaimed(process.env) };
    const reason = refusal(input, place);
    if (reason !== null) {
      process.stderr.write(`${reason}\n`);
      process.exitCode = 2;
    }
  } catch (error) {
    process.stderr.write(`factory-pull: 確かめられなかったので通します（${error}）\n`);
  }
}
