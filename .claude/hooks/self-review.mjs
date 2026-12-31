#!/usr/bin/env node
// 書いた本人の自己レビューの始まりと結果を残す。レビュー役の結果と、同じ commit で比べるため（Issue #2179）。
// 自己申告なので、push を通す合否（findings.mjs の saveVerdict）には書かない。
//
//   node .claude/hooks/self-review.mjs start [<commit>]
//   node .claude/hooks/self-review.mjs <pass か stop> [<commit>] < <止める指摘などの本文>
//
// commit を省くと HEAD。残せなければ、理由を出して 1 で終わる。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";

import { findings, git, loggedBranches, record, storeDir, verdictOf } from "./findings.mjs";
import { isMain } from "./owner-guard.mjs";
import { branchAt } from "./prereview-record.mjs";

/** 集計（queries/ と src/console/trace-runs.ts）は、この名前の行をレビュー役の分から除く */
export const NAME = "self-review";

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
function assertOpen(dir, sha) {
  const short = sha.slice(0, 7);
  if (verdictOf(dir, sha) !== null) {
    throw new Error(`${short} には、レビュー役の結果がもうある（後から足した自己レビューは比べられない）`);
  }
  const done = loggedBranches(dir).some((branch) =>
    findings(dir, branch).some((f) => f.kind === "review" && f.name === NAME && f.head === sha),
  );
  if (done) throw new Error(`${short} には、自己レビューの結果がもうある`);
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
export function start(dir, commit = "HEAD") {
  const { sha, startFile } = commitAt(dir, commit);
  assertOpen(dir, sha);
  if (readStart(startFile) !== null) return;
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
  const branch = branchAt(dir, sha);
  if (branch === null) throw new Error(`${sha.slice(0, 7)} を含むブランチが無い`);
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
