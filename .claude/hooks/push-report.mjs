#!/usr/bin/env node
// 手元で突き返されたもの（検査とレビュー）・検査にかかった時間・役とコマンドの種類（activity-record.mjs）を、PR のコメントに残す。記録の置き場（clone）ごとに 1 つ。PostToolUse の Bash で push か PR の作成の後に、
// Stop でターンの終わりに動く。Stop でも送るのは、AI の回では、PR が push の後に `/done` の中でできるため（docs/jobs/implement.md）。
// 手元で直した指摘は CI に出ないので、どの段が何回・何を止めたかを、後から数えられるようにする。
// 送れなくても作業は止めない。記録は手元に残るので、次に外へ送ったときに送り直す。
// 印（markerOf）を替えるときは、オーケストレーターが人の答えと数えないように、src/github/core/schema.ts の MARK も合わせる。

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { activeBranches, activities, lastActiveAt } from "./activity-record.mjs";
import { findings, git, loggedBranches, storeDir, storeId } from "./findings.mjs";
import { isMain, isOutward, readInput } from "./owner-guard.mjs";
import { RECORD_NAME } from "./prereview-record.mjs";
import { NAME as SELF_REVIEW } from "./self-review.mjs";

const COMMENTS_PER_PAGE = 100;
/**
 * 前に書いたコメントを見つける目印。置き場の名前を入れるのは、手元の記録で書き直すため。1 つの PR を別のコンテナの
 * セッションが続けたとき、前のセッションのコメントを書き直すと、もう無い記録が消える
 * @param {string | null} id
 */
export const markerOf = (id) => `<!-- push-check-findings clone=${id} -->`;
/** GitHub の上限（65,536 字）に、見出しと表の分の余りを残した長さ */
export const MAX_DETAILS = 60_000;
/** 時間の表に出す行の数。1 回の push で 5 行（15 回分）。超えた古い分は、前のコメントで D1 に写っている（PR ができる前の分は落ちる） */
export const MAX_TIMES = 75;
/** 種類の表に出すコマンドの数。超えた古い分は、時間の表と同じで、前のコメントで D1 に写っている */
export const MAX_COMMANDS = 300;
/** 種類の表の行に使う長さ。役は、ふつうの ID の長さなら 1,000 件ほどまで、すべて入る */
const MAX_ACTIVITY_CHARS = 40_000;
/** 役とコマンドの種類だけが増えたブランチを、PR を探す相手から外すまでの時間 */
const ACTIVE_MS = 24 * 60 * 60_000;
/** 直の URL と、プロキシ越しの URL（…/git/<owner>/<repo>） */
const REMOTES = [
  /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/u,
  /\/git\/([^/]+)\/([^/]+?)(?:\.git)?$/u,
];

/** @typedef {import("./findings.mjs").Finding} Finding */
/** @typedef {import("./activity-record.mjs").Activity} Activity */

/** @param {Finding} f */
const labelOf = (f) => (f.kind === "review" ? `レビュー（${f.name}）` : `検査（${f.name}）`);

/**
 * 囲みの中でも bot は本文を読むので、@ と <!-- を崩す（返事に引かれた bot 向けのコマンドを動かさない）
 * @param {string} text
 */
function fenced(text) {
  const shown = text.replaceAll("<!--", "<!- -").replaceAll("@", "＠");
  const longest = Math.max(2, ...[...shown.matchAll(/`+/gu)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${shown}\n${fence}`;
}

/** @param {Finding} f */
const detail = (f) =>
  `<details><summary>${labelOf(f)}・${f.verdict === "stop" ? "突き返し" : "合格"}・${f.head.slice(0, 7)}・${f.at}</summary>\n\n${fenced(f.output)}\n\n</details>`;

/**
 * 検査を 1 回流した時間。この行は src/ingest/core/findings.ts が読む
 * @param {Finding} f
 */
const timeRow = (f) =>
  `| ${f.name} | ${f.verdict === "stop" ? "突き返し" : "合格"} | ${((f.ms ?? 0) / 1000).toFixed(1)} | ${f.head.slice(0, 7)} | ${f.at} |`;

/** @param {readonly Finding[]} times */
const timeTable = (times) =>
  [
    "<details><summary>検査にかかった時間</summary>\n",
    "| 検査 | 結果 | 秒 | commit | 終わった時刻 |",
    "| --- | --- | ---: | --- | --- |",
    ...times.slice(-MAX_TIMES).map(timeRow),
    "\n</details>",
  ].join("\n");

/**
 * 新しいものから、上限に収まる分だけ（並びは古い順）
 * @param {string[]} details
 * @param {number} limit
 */
function fitting(details, limit) {
  let size = 0;
  const from = details.findLastIndex((d) => (size += d.length + 2) > limit);
  return details.slice(from + 1);
}

/**
 * 役とコマンドの種類。この行は src/ingest/core/findings.ts が読む
 * @param {readonly Activity[]} all
 */
function activityTable(all) {
  const rowsOf = (/** @type {Activity["kind"]} */ kind) =>
    all.filter((a) => a.kind === kind).map((a) => `| ${a.kind} | ${a.word} | ${a.id} |`);
  // 数の少ない役を先に入れ、残りをコマンドに使う
  const agents = fitting(rowsOf("agent"), MAX_ACTIVITY_CHARS);
  const left = MAX_ACTIVITY_CHARS - agents.join("\n\n").length;
  return [
    "<details><summary>サブエージェントの役とコマンドの種類</summary>\n",
    "| 種別 | 語 | ID |",
    "| --- | --- | --- |",
    ...agents,
    ...fitting(rowsOf("bash").slice(-MAX_COMMANDS), left),
    "\n</details>",
  ].join("\n");
}

/**
 * @param {readonly Finding[]} all
 * @param {string} marker
 * @param {readonly Activity[]} [active]
 */
export function commentBody(all, marker, active = []) {
  const stopsAndPasses = all.filter((f) => f.kind !== "time");
  const times = all.filter((f) => f.kind === "time");
  const groups = [...Map.groupBy(stopsAndPasses, labelOf)];
  const rows = groups.map(([label, group]) => {
    const stops = group.filter((f) => f.verdict === "stop").length;
    return `| ${label} | ${stops} |`;
  });
  const details = stopsAndPasses.map(detail);
  const table = active.length > 0 ? [activityTable(active)] : [];
  const shown = fitting(details, MAX_DETAILS - table.join("").length);
  const omitted = details.length - shown.length;
  return [
    `${marker}\n### push の前に手元で突き返された記録`,
    rows.length > 0
      ? ["| 段 | 突き返された回数 |", "| --- | ---: |", ...rows].join("\n")
      : "突き返しは無い。",
    ...(times.length > 0 ? [timeTable(times)] : []),
    ...table,
    ...(omitted > 0 ? [`長いので、古い ${omitted} 件の中身は省いた。`] : []),
    ...shown,
    "---\n_Generated by [Claude Code](https://claude.ai/code)_",
  ].join("\n\n");
}

/** PATH から探さない（依存が置いた同じ名前のコマンドを動かさない）。順は、クラウドと Intel の Mac・Linux・Apple の Mac */
const GH_PLACES = ["/usr/local/bin/gh", "/usr/bin/gh", "/opt/homebrew/bin/gh"];

/**
 * gh api を呼ぶ。失敗したら null
 * @param {string[]} args
 * @param {unknown} [body]
 */
function ghApi(args, body) {
  const gh = GH_PLACES.find((place) => existsSync(place));
  if (gh === undefined) return null;
  const result = spawnSync(gh, ["api", ...args, ...(body ? ["--input", "-"] : [])], {
    encoding: "utf8",
    input: body ? JSON.stringify(body) : undefined,
    timeout: 15_000,
  });
  return result.status === 0 ? JSON.parse(result.stdout) : null;
}

/** @param {string} root */
export function repositoryAt(root) {
  const url = git(root, ["remote", "get-url", "origin"]) ?? "";
  const match = REMOTES.map((form) => form.exec(url)).find((m) => m !== null);
  return match ? { owner: match[1], path: `repos/${match[1]}/${match[2]}` } : null;
}

/**
 * @param {typeof ghApi} api
 * @param {string} url
 * @param {string} marker
 * @returns {{ id: number, body: string } | undefined | null} 無ければ undefined、読めなければ null
 */
function findComment(api, url, marker) {
  for (let page = 1; ; page++) {
    const comments = api([`${url}?per_page=${COMMENTS_PER_PAGE}&page=${page}`]);
    if (comments === null) return null;
    const mine = comments.find((/** @type {any} */ c) => c.body?.startsWith(marker));
    if (mine !== undefined || comments.length < COMMENTS_PER_PAGE) return mine;
  }
}

/**
 * @param {typeof ghApi} api
 * @param {string} path
 * @param {number} number
 * @param {{ marker: string, body: string }} comment
 * @returns {boolean} コメントが body になったか
 */
function upsert(api, path, number, { marker, body }) {
  const mine = findComment(api, `${path}/issues/${number}/comments`, marker);
  // 読めないまま書くと、同じコメントが重なる
  if (mine === null) return false;
  if (mine?.body === body) return true;
  const to = mine
    ? ["-X", "PATCH", `${path}/issues/comments/${mine.id}`]
    : ["-X", "POST", `${path}/issues/${number}/comments`];
  return api(to, { body }) !== null;
}

/**
 * @param {string} root
 * @param {string} branch
 */
const sentFile = (root, branch) =>
  join(storeDir(root) ?? root, "sent", `${encodeURIComponent(branch)}.json`);

/**
 * 送った先の PR と、その PR の記録の始まり・終わり。同じ名前のブランチで次の PR を作ったとき、前の PR の分を載せない。
 * active は、役とコマンドの種類の始まり・終わり（前の版が書いたファイルには無い）
 * next は、次の PR の記録の始まり。載せずにおいた自己レビューがあれば、そこから（前の版が書いたファイルには無い）
 * @typedef {{ from: number, to: number }} Range
 * @typedef {Range & { number: number, next?: number, active: Range }} Sent
 * @param {string} file
 * @returns {Sent}
 */
function readSent(file) {
  const none = { number: 0, from: 0, to: 0, active: { from: 0, to: 0 } };
  return existsSync(file) ? { ...none, ...JSON.parse(readFileSync(file, "utf8")) } : none;
}

/**
 * 送っていない記録があるか。ブランチを離れるコマンドはいつも送った後に残るので、終わったブランチの PR を、
 * ターンの終わりごとにいつまでも探さないよう、種類だけの増えは新しいうちだけ見る
 * @param {{ sent: Sent, all: readonly Finding[], active: readonly Activity[] }} records
 * @param {number} activeAt
 */
const hasNews = ({ sent, all, active }, activeAt) =>
  sent.to !== all.length ||
  (sent.active.to !== active.length && Date.now() - activeAt < ACTIVE_MS);

/**
 * ここから後の自己レビューは、まだ載せない（無ければ末尾）。レビュー役は PR のコメントを読めるので、返事より前に公開しない
 * @param {readonly Finding[]} all
 */
function heldFrom(all) {
  const reviewed = all.findLastIndex((f) => f.kind === "review" && f.name === RECORD_NAME);
  const held = all.findIndex((f, i) => i > reviewed && f.name === SELF_REVIEW);
  return held === -1 ? all.length : held;
}

/**
 * @param {string} root
 * @param {typeof ghApi} api
 * @returns {string[]} 送れなかったブランチ（PR がまだ無いブランチは含まない）
 */
export function report(root, api = ghApi) {
  const repository = repositoryAt(root);
  if (repository === null) return [];
  const { owner, path } = repository;
  const marker = markerOf(storeId(root));
  const branches = new Set([...loggedBranches(root), ...activeBranches(root)]);
  return [...branches].filter((branch) => {
    const all = findings(root, branch);
    const active = activities(root, branch);
    const file = sentFile(root, branch);
    const sent = readSent(file);
    // 記録が増えていないブランチの PR を、外へ送るたびに読まない
    if (!hasNews({ sent, all, active }, lastActiveAt(root, branch))) return false;
    const head = encodeURIComponent(`${owner}:${branch}`);
    const pulls = api([`${path}/pulls?state=open&head=${head}`]);
    if (pulls === null) return true;
    if (pulls.length === 0) return false;
    const { number } = pulls[0];
    const start = (/** @type {Range} */ range) => (sent.number === number ? range.from : range.to);
    const [from, activeFrom] = [start({ ...sent, to: sent.next ?? sent.to }), start(sent.active)];
    const held = heldFrom(all);
    const shown = all.filter((f, i) => i >= from && (f.name !== SELF_REVIEW || i < held));
    const body = commentBody(shown, marker, active.slice(activeFrom));
    if (!upsert(api, path, number, { marker, body })) return true;
    mkdirSync(dirname(file), { recursive: true });
    const range = { from: activeFrom, to: active.length };
    writeFileSync(file, JSON.stringify({ number, from, to: all.length, next: held, active: range }));
    return false;
  });
}

/** @param {any} input */
export const isDue = (input) =>
  input?.hook_event_name === "Stop" ||
  (input?.tool_name === "Bash" && isOutward(input?.tool_input?.command));

async function main() {
  if (!isDue(await readInput())) return;
  const failed = report(process.env.CLAUDE_PROJECT_DIR || process.cwd());
  if (failed.length > 0) {
    process.stderr.write(`push-report: PR に残せなかった（次に送り直す）: ${failed.join(", ")}\n`);
  }
}

if (isMain(import.meta.url)) {
  await main().catch((error) => {
    process.stderr.write(`push-report: ${error?.message ?? error}\n`);
  });
}
