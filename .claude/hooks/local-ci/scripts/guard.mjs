// Local CI のモードが observe のリポジトリで、手元の検査の記録（run.mjs が残す）の無い commit の push を断る。検査は流さない。
// CI の答えと比べる記録を貯めるためのもので、守りではない。記録があれば中身を見ずに通し、確かめられないときも通す。
// プラグインの hooks.json と、リポジトリの .claude/settings.json の両方から動く。
// 断り方（終了コード 2 と、理由の標準エラー）は https://code.claude.com/docs/en/hooks-reference による。

import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { stepsIn } from "./push.mjs";
import { git, NEW, Refs } from "./refs.mjs";

/** @typedef {{ root: string, store: string, sha: string }} Target store は、記録の置き場 */

const REMOTE = /[/:](?<name>[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u;
/** フックの時間切れ（10 秒）より先に諦める */
const ASK_TIMEOUT_MS = 5_000;
const MARK_KEEP_MS = 60 * 60_000;

/** @param {Target} target */
const isSettled = ({ root, store, sha }) =>
  sha !== NEW &&
  (existsSync(join(store, `${sha}.jsonl`)) ||
    git(root, "rev-list", "-n1", sha, "--not", "--remotes=origin") === "");

/**
 * 記録の要る push。もう origin にある commit と、記録のある commit は除く
 * @param {string} command
 * @param {string} cwd
 * @returns {Target[]}
 */
function targetsIn(command, cwd) {
  const refs = new Refs();
  return stepsIn(command, cwd)
    .map((step) => refs.advance(step))
    .filter((sent) => sent !== null)
    .map(({ root, common, sha }) => ({ root, sha, store: join(common, "local-ci") }))
    .filter((target) => !isSettled(target));
}

/** @param {string} store */
function dropOldMarks(store) {
  for (const name of readdirSync(store).filter((entry) => entry.endsWith(".asked"))) {
    const file = join(store, name);
    if (Date.now() - statSync(file).mtimeMs > MARK_KEEP_MS) rmSync(file, { force: true });
  }
}

/**
 * 同じ道具の使用を、もう片方の入口が見ているか。相手の入口が動くかは環境から決められないので、先に着いたほうが印を置く
 * @param {string} store
 * @param {unknown} id
 */
function isTaken(store, id) {
  if (typeof id !== "string" || !/^[\w-]+$/u.test(id)) return false;
  try {
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, `${id}.asked`), "", { flag: "wx" });
    dropOldMarks(store);
    return false;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EEXIST";
  }
}

/**
 * 本体の Worker の `GET /local-ci`（台帳に無ければ 404）
 * @param {string} worker 環境の値に、リポジトリの頭（`/r/<owner>/<name>`）まで入れてあることがある
 * @param {string} name
 * @param {RequestInit} init
 * @param {typeof fetch} send
 */
async function observes(worker, name, init, send) {
  const base = worker.replace(/(?:\/r\/[^/]+\/[^/]+)?\/?$/u, "");
  const answer = await send(`${base}/r/${name}/local-ci`, init);
  if (!answer.ok && answer.status !== 404) throw new Error(`HTTP ${answer.status}`);
  return answer.ok && (await answer.json()).mode === "observe";
}

/** @param {Target} target */
function reasonOf({ root, sha }) {
  const how = `数分かかることがあるので、裏で流して待つ。落ちた検査があっても、流してあれば送れる（CI の答えと比べる記録を貯めるため）:
cd "${root}" && node "${join(import.meta.dirname, "run.mjs")}"`;
  if (sha === NEW)
    return `commit と push を 1 つのコマンドで流すと、新しい commit の手元の検査の記録が無いまま送られる。commit・検査・push を、別々のコマンドに分ける。${how}`;
  const first = sha === git(root, "rev-parse", "HEAD") ? "" : `${sha} を取り出してから、`;
  return `送る commit（${sha.slice(0, 7)}）に、手元の検査の記録が無い。${first}次を流してから送り直す。${how}`;
}

/**
 * リポジトリの名前ごとの、最初の push。聞くのをリポジトリごとに 1 回にする
 * @param {Target[]} targets
 */
function byRepository(targets) {
  /** @type {Map<string, Target>} */
  const found = new Map();
  for (const target of targets.toReversed()) {
    const url = git(target.root, "remote", "get-url", "origin") ?? "";
    const name = REMOTE.exec(url)?.groups?.name;
    if (name !== undefined) found.set(name, target);
  }
  return found;
}

/**
 * @param {any} input フックの標準入力の JSON
 * @param {{ env: Record<string, string | undefined>, fetch?: typeof fetch }} place
 * @returns {Promise<string | null>} 断る理由
 */
export async function refusal(input, { env, fetch: send = fetch }) {
  if (!env.FACTORY_WORKER_URL) return null;
  const targets = targetsIn(String(input.tool_input?.command ?? ""), input.cwd ?? process.cwd());
  const first = targets.at(0);
  if (first === undefined || isTaken(first.store, input.tool_use_id)) return null;
  /** @type {RequestInit} 期限は、聞く数によらず、全部で 1 つ */
  const init = { signal: AbortSignal.timeout(ASK_TIMEOUT_MS), redirect: "error" };
  for (const [name, target] of byRepository(targets))
    if (await observes(env.FACTORY_WORKER_URL, name, init, send)) return reasonOf(target);
  return null;
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    const reason = await refusal(JSON.parse(await text(process.stdin)), { env: process.env });
    if (reason !== null) {
      process.stderr.write(`${reason}\n`);
      process.exitCode = 2;
    }
  } catch (error) {
    process.stderr.write(`local-ci: 確かめられなかったので通します（${error}）\n`);
  }
}
