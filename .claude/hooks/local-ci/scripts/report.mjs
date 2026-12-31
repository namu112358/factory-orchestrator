// Local CI のモードが observe のリポジトリで、手元の検査の記録（run.mjs が残す）を PR のコメントに書く。コンテナと一緒に消える前に、
// 本体の Worker が D1 に写せるようにするため。push か PR の作成の後（PostToolUse）と、ターンの終わり（Stop）に動く。Stop でも動くのは、
// 自動の回では、PR が push の後にできるため。
// 書けなくても作業は止めない。記録は手元に残るので、次に動いたときに書く。
// プラグインの hooks.json と、リポジトリの .claude/settings.json の両方から動く。

import { randomUUID } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { commentBody, fitting, markerOf } from "./comment.mjs";
import { ghApi, pullOf, writeComment } from "./github.mjs";
import { isPushed, treeOf } from "./refs.mjs";
import { observes, repositoryAt } from "./worker.mjs";

/** @typedef {import("./run.mjs").Run} Run */
/** @typedef {import("./refs.mjs").Tree} Tree */
/** @typedef {{ sha: string, runs: Run[] }} Record */
/** @typedef {{ [sha: string]: { pull: number, runs: number } }} Sent 書いた PR と、書いた回の数 */
/** @typedef {{ root: string, store: string, name: string, api: import("./github.mjs").Api }} Target */
/** @typedef {<T>(job: () => Promise<T>) => Promise<T | undefined>} Attempt */
/** @typedef {{ env: { [name: string]: string | undefined }, fetch?: typeof fetch, api?: import("./github.mjs").Api }} Place */

/** 終わったブランチの commit のために、ターンの終わりごとに GitHub を読み続けない */
const ACTIVE_MS = 24 * 60 * 60_000;
/** フックの時間切れ（60 秒）より先に諦める */
const TIMEOUT_MS = 45_000;
/** フックの時間切れより古い鍵は、止められた回の残り */
const LOCK_MS = 60_000;
const RECORD = /^(?<sha>[0-9a-f]{40})\.jsonl$/u;
/** 当たりすぎても、書くものが無ければ外を読まない */
const SENDS = /push|pull|submit|sync|\bpr\b/u;

/** @param {string} line */
function runOf(line) {
  try {
    return [/** @type {Run} */ (JSON.parse(line))];
  } catch {
    // 書いている途中で止められた行
    return [];
  }
}

/**
 * @param {string} store
 * @returns {Record[]}
 */
const recordsIn = (store) =>
  readdirSync(store).flatMap((file) => {
    const sha = RECORD.exec(file)?.groups?.sha;
    if (sha === undefined) return [];
    return [{ sha, runs: readFileSync(join(store, file), "utf8").split("\n").flatMap(runOf) }];
  });

/** @param {string} store */
const sentFile = (store) => join(store, "sent.json");

/**
 * @param {string} store
 * @returns {Sent}
 */
const sentIn = (store) =>
  existsSync(sentFile(store)) ? JSON.parse(readFileSync(sentFile(store), "utf8")) : {};

/**
 * 書きかけを、もう片方の入口に読ませない
 * @param {string} store
 * @param {Sent} sent
 */
function saveSent(store, sent) {
  const next = `${sentFile(store)}.next`;
  writeFileSync(next, JSON.stringify(sent));
  renameSync(next, sentFile(store));
}

/**
 * まだ書いていない回のある、push した commit の記録
 * @param {string} root
 * @param {string} store
 */
function unsentIn(root, store) {
  const sent = sentIn(store);
  const since = Date.now() - ACTIVE_MS;
  return recordsIn(store).filter(
    ({ sha, runs }) =>
      runs.length > (sent[sha]?.runs ?? 0) &&
      Date.parse(runs.at(-1)?.at ?? "") > since &&
      isPushed(root, sha),
  );
}

/**
 * 無いときだけ作れるファイル。もうあれば false
 * @param {string} file
 * @param {string} content
 */
function create(file, content) {
  try {
    writeFileSync(file, content, { flag: "wx" });
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "EEXIST") return false;
    throw error;
  }
}

/** @param {string} store */
function cloneOf(store) {
  const file = join(store, "clone");
  create(file, randomUUID());
  return readFileSync(file, "utf8");
}

/** @param {string} lock */
function dropOldLock(lock) {
  const { mtimeMs } = statSync(lock, { throwIfNoEntry: false }) ?? { mtimeMs: Infinity };
  if (Date.now() - mtimeMs > LOCK_MS) rmSync(lock, { force: true });
}

/**
 * 2 つの入口が同時に「コメントが無い」と読むと、コメントが 2 つできるので、書く間は 1 つだけにする
 * @param {string} store
 * @param {() => Promise<void>} job
 */
async function alone(store, job) {
  const lock = join(store, "sending");
  dropOldLock(lock);
  if (!create(lock, "")) return;
  try {
    await job();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * まだ書いていない記録のある commit を、載せる PR ごとに分ける
 * @param {Target} target
 * @param {Attempt} attempt
 */
async function unsentByPull({ root, store, name, api }, attempt) {
  /** @type {Map<number, string[]>} */
  const found = new Map();
  for (const { sha } of unsentIn(root, store)) {
    const pull = await attempt(() => pullOf(api, name, sha));
    if (pull !== undefined) found.set(pull, [...(found.get(pull) ?? []), sha]);
  }
  return found;
}

/**
 * 今回書く回。収まらない分は、次に動いたときに書けるよう、古い commit から選ぶ。書いた数は記録のファイルの先頭から数えるので、commit の中の順は変えない
 * @param {Record[]} records
 * @param {Sent} sent
 */
function nextBatch(records, sent) {
  const fresh = records
    .map(({ sha, runs }) => runs.slice(sent[sha]?.runs ?? 0).map((run) => ({ sha, run })))
    .filter((runs) => runs.length > 0)
    .toSorted(([a], [b]) => a.run.at.localeCompare(b.run.at))
    .flat();
  return fresh.slice(0, fitting(fresh.map(({ run }) => run)).length);
}

/**
 * @param {Target} target
 * @param {Attempt} attempt
 */
async function send(target, attempt) {
  const { store, name, api } = target;
  const clone = cloneOf(store);
  const found = await unsentByPull(target, attempt);
  const before = sentIn(store);
  const records = recordsIn(store);
  for (const [pull, shas] of found) {
    const batch = nextBatch(
      records.filter(({ sha }) => shas.includes(sha)),
      before,
    );
    const written = records.flatMap(({ sha, runs }) =>
      before[sha]?.pull === pull || shas.includes(sha) ? runs.slice(0, before[sha]?.runs ?? 0) : [],
    );
    const fresh = batch.map(({ run }) => run);
    const comment = { marker: markerOf(clone), body: commentBody(fresh, clone, written) };
    await attempt(async () => {
      await writeComment(api, { name, pull }, comment);
      const wrote = [...Map.groupBy(batch, ({ sha }) => sha)].map(([sha, runs]) => [
        sha,
        { pull, runs: (before[sha]?.runs ?? 0) + runs.length },
      ]);
      saveSent(store, { ...sentIn(store), ...Object.fromEntries(wrote) });
    });
  }
}

/**
 * スレッドは clone の 1 つ上で始まるので、すぐ下も見る
 * @param {(string | undefined)[]} starts
 * @returns {Tree[]}
 */
function treesAt(starts) {
  const places = starts
    .filter((start) => start !== undefined && existsSync(start))
    .flatMap((/** @type {any} */ start) => [
      start,
      ...readdirSync(start)
        .map((child) => join(start, child))
        .filter((child) => existsSync(join(child, ".git"))),
    ]);
  const trees = places.map((place) => treeOf(place)).filter((tree) => tree !== null);
  return [...new Map(trees.map((tree) => [tree.common, tree])).values()];
}

/** @param {any} input */
const isDue = ({ hook_event_name: event, tool_name: tool, tool_input: given }) =>
  event === "Stop" || (tool === "Bash" && SENDS.test(String(given?.command)));

/**
 * @param {Tree} tree
 * @param {(name: string) => Promise<boolean>} isObserved
 * @param {import("./github.mjs").Api} api
 * @param {Attempt} attempt
 */
async function reportTree({ root, common }, isObserved, api, attempt) {
  const store = join(common, "local-ci");
  if (!existsSync(store) || unsentIn(root, store).length === 0) return;
  const name = repositoryAt(root);
  if (name !== undefined && (await isObserved(name)))
    await alone(store, () => send({ root, store, name, api }, attempt));
}

/**
 * @param {any} input フックの標準入力の JSON
 * @param {Place} place
 */
export async function report(input, { env, fetch: ask = fetch, api }) {
  const worker = env.FACTORY_WORKER_URL;
  if (!worker || !isDue(input)) return;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  /** @param {string} name */
  const isObserved = (name) => observes(worker, name, { signal, redirect: "error" }, ask);
  /** @type {unknown[]} */
  const failures = [];
  /** @type {Attempt} 1 つの PR に書けない間も、ほかの PR には書く */
  const attempt = async (job) => {
    try {
      return await job();
    } catch (error) {
      failures.push(error);
      return undefined;
    }
  };
  for (const tree of treesAt([input.cwd, env.CLAUDE_PROJECT_DIR]))
    await attempt(() => reportTree(tree, isObserved, api ?? ghApi(signal), attempt));
  if (failures.length > 0) throw failures[0];
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    await report(JSON.parse(await text(process.stdin)), { env: process.env });
  } catch (error) {
    process.stderr.write(`local-ci: 記録を PR に書けなかった（次に書き直す）: ${error}\n`);
  }
}
