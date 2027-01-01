// gh か GitHub の MCP で PR を作る前に止め、bot の名前で作るスクリプトへ案内する。
// 守りではなく案内なので、シェルを完全には読まない（回り込めても、作者が人になるだけ）。
// 案内するのは、オーケストレーターの入っているリポジトリだけ。入っているかを Worker に聞けないときは、PR 作りだけを断る
// （通すと、Worker の止まっている間だけ、人の名義の PR が生まれる）。入力や作る先を読めないときは通す。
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
 * サーバーの名前はコネクタごとに違うので、末尾の道具の名前だけを見る（hooks.json の matcher と同じ）
 * @param {unknown} tool
 */
const isPullTool = (tool) =>
  typeof tool === "string" && tool.startsWith("mcp__") && tool.endsWith("__create_pull_request");
const NAME_PART = /^[\w.-]+$/u;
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
  const { installed } = await response.json();
  if (typeof installed !== "boolean") throw new Error("installed が真偽値でない");
  return installed;
}

/**
 * PR を作る先の owner/name。PR を作らないか、作る先を読めなければ undefined
 * @param {any} input
 * @param {(dir: string) => string} originOf
 */
function repositoryOf(input, originOf) {
  const { command, owner, repo } = input.tool_input ?? {};
  if (isPullTool(input.tool_name))
    return [owner, repo].every((part) => NAME_PART.test(part ?? "")) ? `${owner}/${repo}` : undefined;
  const target = findPull(String(command ?? ""), input.cwd ?? process.cwd());
  if (target === null) return undefined;
  return "dir" in target ? nameOfRemote(originOf(target.dir)) : target.name;
}

/**
 * @param {string} worker
 * @param {string} repository
 * @param {typeof fetch} send
 * @returns {Promise<string | null>} 断る理由
 */
async function reasonOf(worker, repository, send) {
  try {
    if (!(await isInstalled(worker, repository, send))) return null;
  } catch (error) {
    return `${repository} にオーケストレーターが入っているかを確かめられないので、PR を作らない（${error}）。ブランチは残し、時間をおいて同じ操作を流し直す。続くなら、gh や GitHub のコネクタでも作らず、頼んだ人に伝える。`;
  }
  const script = join(import.meta.dirname, "open-pull.mjs");
  return `PR は、オーケストレーターの bot の名前で作る（人の名前で作ると、頼んだ本人がその PR を Approve できなくなる）。push した後に、${repository} の clone の中で次を流す:
NODE_USE_ENV_PROXY=1 node "${script}" --title "<題>" --body-file <一時のディレクトリの本文のファイル> [--base <ブランチ>]
作れないときは、スクリプトが、理由と次にすることを答える。gh や GitHub のコネクタでは作らない。`;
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
  const worker = env.FACTORY_WORKER_URL;
  if (!worker || claimed) return null;
  const repository = repositoryOf(input, originOf);
  return repository ? await reasonOf(worker, repository, send) : null;
}

/**
 * フックとして流す。refuse が投げたら通す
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
