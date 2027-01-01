// gh で PR を作る前に止め、bot の名前で作るスクリプトへ案内する。
// 守りではなく案内なので、シェルを完全には読まない（回り込めても、作者が人になるだけ）。
// 案内するのは、オーケストレーターの入っているリポジトリだけ。確かめられないときは通す。
// 断り方（終了コード 2 と、理由の標準エラー）は https://code.claude.com/docs/en/hooks-reference による。

import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { findPull } from "./command.mjs";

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

/**
 * スクリプトが断られたときに、gh の頭に付けさせる印。ファイルの印にしないのは、書けない・道具の中とフックで場所が違う環境
 * （Bash のサンドボックス）で、gh まで使えなくなるため
 */
export const USE_GH_MARK = "FACTORY_PULL_USE_GH=1";
const REMOTE = /[/:](?<name>[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u;
/** @param {string} url */
export const nameOfRemote = (url) => REMOTE.exec(url.trim())?.groups?.name;

/**
 * Worker の URL の根元。環境の値に、リポジトリの頭（`/r/<owner>/<name>`）まで入れてあることがある
 * @param {string} url
 */
export const workerRoot = (url) => url.replace(/(?:\/r\/[^/]+\/[^/]+)?\/?$/u, "");

/** @param {string} dir */
export const readOrigin = (dir) =>
  spawnSync("/usr/bin/git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8" }).stdout ?? "";

/** フックの時間切れ（hooks.json の timeout）より先に諦める */
const ASK_TIMEOUT_MS = 5_000;

/**
 * オーケストレーターが入っているか（本体の Worker の `GET /installed`。台帳に無ければ 404）
 * @param {string} worker
 * @param {string} repository
 * @param {typeof fetch} send
 */
export async function isInstalled(worker, repository, send) {
  const response = await send(`${workerRoot(worker)}/r/${repository}/installed`, {
    redirect: "error",
    signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()).installed === true;
}

/**
 * @param {any} input フックの標準入力の JSON
 * @param {{ env: Record<string, string | undefined>, claimed: boolean, originOf?: (dir: string) => string, fetch?: typeof fetch }} place
 * @returns {Promise<string | null>} 断る理由
 */
export async function refusal(
  input,
  { env, claimed, originOf = readOrigin, fetch: send = fetch },
) {
  if (!env.FACTORY_WORKER_URL || claimed) return null;
  const command = String(input.tool_input?.command ?? "");
  const target = findPull(command, input.cwd ?? process.cwd(), USE_GH_MARK);
  if (target === null) return null;
  const repository = "dir" in target ? nameOfRemote(originOf(target.dir)) : target.name;
  if (!repository || !(await isInstalled(env.FACTORY_WORKER_URL, repository, send))) return null;
  const script = join(import.meta.dirname, "open-pull.mjs");
  return `PR は、オーケストレーターの bot の名前で作る（人の名前で作ると、頼んだ本人がその PR を Approve できなくなる）。push した後に、${repository} の clone の中で次を流す:
NODE_USE_ENV_PROXY=1 node "${script}" --title "<題>" --body-file <一時のディレクトリの本文のファイル> [--base <ブランチ>]
作れない環境なら、スクリプトが、gh で作る形を答える。`;
}

/**
 * フックとして流す。確かめられなければ通す
 * @param {typeof refusal} refuse
 */
export async function runHook(refuse) {
  try {
    const input = JSON.parse(await text(process.stdin));
    const place = { env: process.env, claimed: isClaimed(process.env) };
    const reason = await refuse(input, place);
    if (reason !== null) {
      process.stderr.write(`${reason}\n`);
      process.exitCode = 2;
    }
  } catch (error) {
    process.stderr.write(`factory-pull: 確かめられなかったので通します（${error}）\n`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)
  await runHook(refusal);
