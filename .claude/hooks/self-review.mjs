#!/usr/bin/env node
// 書いた本人の自己レビューの始まりと結果を残す。レビュー役の結果と、同じ commit で比べるため（Issue #2179）。
// 自己申告なので、push を通す合否（findings.mjs の saveVerdict）には書かない。
//
//   NODE_USE_ENV_PROXY=1 node .claude/hooks/self-review.mjs start [<commit>]
//   node .claude/hooks/self-review.mjs <pass か stop> [<commit>] < <止める指摘などの本文>
//
// commit を省くと HEAD。start は、自己レビューをするかを本体の Worker（GET /self-review）に聞き、しないなら始まりを残さない。
// しない・残せないときは、理由を出して 1 で終わる。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";

import { findings, git, loggedBranches, record, storeDir, verdictOf } from "./findings.mjs";
import { askWorker, repositoryAt } from "./local-ci/scripts/worker.mjs";
import { isMain } from "./owner-guard.mjs";
import { branchAt, RECORD_NAME } from "./prereview-record.mjs";

/** 集計（queries/ と src/console/trace-runs.ts）は、この名前の行をレビュー役の分から除く */
export const NAME = "self-review";
/** 答えない Worker を待ち続けて、レビュー役を呼べなくならないようにする */
const ASK_TIMEOUT_MS = 5_000;

/**
 * @param {string} dir
 * @param {string} commit
 */
function commitAt(dir, commit) {
  const sha = git(dir, ["rev-parse", "--verify", "-q", `${commit}^{commit}`]);
  const store = storeDir(dir);
  if (sha === null || store === null) throw new Error(`commit が見つからない: ${commit}`);
  return { sha, startFile: join(store, NAME, sha) };
}

/**
 * @param {string} dir
 * @param {string} sha
 */
const selfReviewOf = (dir, sha) =>
  loggedBranches(dir)
    .flatMap((branch) => findings(dir, branch))
    .find((f) => f.kind === "review" && f.name === NAME && f.head === sha);

/**
 * @param {string} dir
 * @param {string} sha
 */
function assertOpen(dir, sha) {
  const short = sha.slice(0, 7);
  if (verdictOf(dir, sha) !== null) {
    throw new Error(`${short} には、レビュー役の結果がもうある（後から足した自己レビューは比べられない）`);
  }
  if (selfReviewOf(dir, sha)) throw new Error(`${short} には、自己レビューの結果がもうある`);
}

/**
 * @param {string} dir
 * @param {string} sha
 */
function branchOf(dir, sha) {
  const branch = branchAt(dir, sha);
  if (branch === null) throw new Error(`${sha.slice(0, 7)} を含むブランチが無い`);
  return branch;
}

/**
 * 別の clone の合否は手元に無い。もう origin にあるなら合格とみなす（prereview-push.mjs の reviewState と同じ）
 * @param {string} dir
 * @param {string} branch
 */
const sideAtOrigin = (dir, branch) =>
  git(dir, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`]) === null ? "first" : "again";

/**
 * どちらの側の自己レビューか。セッションの記憶では、会話の要約や引き継ぎの後に取り違えるので、手元の記録で決める
 * @param {string} dir
 * @param {string} branch
 * @returns {"first" | "again"}
 */
function sideOf(dir, branch) {
  const last = findings(dir, branch).findLast((f) => f.kind === "review" && f.name === RECORD_NAME);
  if (last === undefined) return sideAtOrigin(dir, branch);
  if (last.verdict === "stop") throw new Error("差し戻しの後の見せ直しでは、自己レビューをしない");
  if (selfReviewOf(dir, last.head)?.verdict === "stop") {
    throw new Error("自己レビューだけが見つけた指摘の後の見せ直しでは、自己レビューをしない");
  }
  return "again";
}

/** @param {string} dir */
async function workerAnswer(dir) {
  const worker = process.env.FACTORY_WORKER_URL;
  const name = repositoryAt(dir);
  if (!worker || !name) throw new Error("聞く先（FACTORY_WORKER_URL と origin）が分からない");
  const init = { signal: AbortSignal.timeout(ASK_TIMEOUT_MS), redirect: /** @type {const} */ ("error") };
  const response = await askWorker(worker, `${name}/self-review`, init, fetch);
  if (!response.ok) throw new Error(`Worker が ${response.status} で答えた`);
  return response.json();
}

/**
 * @param {string} dir
 * @param {"first" | "again"} side
 */
async function assertWanted(dir, side) {
  const answer = await workerAnswer(dir);
  if (answer?.[side] !== true) throw new Error(`Worker が「しない」と答えた（${side}）`);
}

/** @param {string} file */
function readStart(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * 2 回呼んでも、初めの時刻のままにする（書き直すと、それまでの費用が 1 回の費用から抜ける）
 * @param {string} dir
 * @param {string} [commit]
 */
export async function start(dir, commit = "HEAD") {
  const { sha, startFile } = commitAt(dir, commit);
  assertOpen(dir, sha);
  if (readStart(startFile) !== null) return;
  await assertWanted(dir, sideOf(dir, branchOf(dir, sha)));
  mkdirSync(dirname(startFile), { recursive: true });
  writeFileSync(startFile, new Date().toISOString());
}

/**
 * @param {string} dir
 * @param {{ verdict: "pass" | "stop", body: string, commit?: string }} result
 */
export function finish(dir, { verdict, body, commit = "HEAD" }) {
  const { sha, startFile } = commitAt(dir, commit);
  assertOpen(dir, sha);
  const startedAt = readStart(startFile);
  if (startedAt === null) {
    throw new Error(`${sha.slice(0, 7)} の自己レビューの始まりが無い（先に start を流す）`);
  }
  if (body.trim() === "") throw new Error("本文が空（見た結果を標準入力で渡す）");
  const branch = branchOf(dir, sha);
  // 始まりの列は D1 に無いので、本文の 1 行めに置く。長い本文は末尾から切れるので、頭なら残る
  const output = `${NAME}: start=${startedAt}\n${body}`;
  record(dir, branch, { kind: "review", name: NAME, verdict, head: sha, output });
}

/** @param {string[]} args */
async function main([action, commit]) {
  const dir = process.cwd();
  if (action === "start") return start(dir, commit);
  if (action !== "pass" && action !== "stop") {
    throw new Error("使い方: self-review.mjs start|pass|stop [<commit>]（pass と stop は、本文を標準入力で渡す）");
  }
  return finish(dir, { verdict: action, body: await text(process.stdin), commit });
}

if (isMain(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`self-review: 記録しなかった。${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
