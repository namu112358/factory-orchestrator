import * as v from "valibot";

import { PULLFROG_REVIEWER } from "../../flow/core/rules.ts";
import { isQueueCheck } from "../../repository/core/merge-queue.ts";
import { DEFAULT_NAMING, matchBranch, type Naming } from "../../repository/core/naming.ts";
/**
 * PR・PR の版（頭の commit）・チェック・レビューの事実を、GitHub の出来事から取り出す。
 * 本文・コメントの文・タイトルは持たない（Pullfrog のレビューの本文は、指摘の件数を数えるのに読むだけで、残さない）。
 * 時刻は本文の時刻（UNIX 時刻のミリ秒）。
 */
import { ownPull } from "./github.ts";
import {
  readEvent,
  type CheckRun,
  type GithubEvent,
  type Pull,
  type Review,
  userShape,
} from "./schema.ts";

/**
 * updatedAt（本文の updated_at）が新しいものだけで書き直す。
 * readyAt は、draft でなく開いた・Ready にした出来事の時刻（ほかは null。最初のものを残す）。
 * mergeSha は、マージされたときだけ（GitHub は、マージしていない PR にも試しのマージの commit を入れるので）。
 * branchLogin・branchRemake は、ブランチの名前の `{login}` の部分と、作り直しの末尾 `-r<n>` の n（形に無い・Issue を引けない
 * なら項目ごと無い）。回を取った人と照らすために残す（今は読んで覚えるだけ）。
 */
export type PullFact = {
  kind: "pull";
  pr: number;
  issue: number | null;
  headRef: string | null;
  branchLogin?: string;
  branchRemake?: number;
  headSha: string | null;
  author: string | null;
  open: boolean;
  openedAt: number | null;
  readyAt: number | null;
  mergedAt: number | null;
  closedAt: number | null;
  mergeSha: string | null;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  updatedAt: number | null;
  /** 向き先のブランチ。答えに無いか、前の版で受け箱に入れた事実なら、欄が無い */
  baseRef?: string;
  /** 答えに無いか、前の版で受け箱に入れた事実なら、欄が無い */
  draft?: boolean;
  /** Ready だった PR を draft に戻した出来事のときだけ、欄がある */
  turnedDraft?: true;
};

/**
 * check_run の completed だけ。title は、マージの列のチェック（repository/core/merge-queue.ts）の題（`output.title`）だけ残す
 * （見直すかを決めるのに使う）
 */
export type CheckFact = {
  kind: "check";
  id: number;
  pr: number | null;
  issue: number | null;
  sha: string | null;
  name: string;
  appSlug: string | null;
  conclusion: string | null;
  startedAt: number | null;
  completedAt: number | null;
  title?: string;
};

/**
 * チェックの記録を D1 の check_results に書く文（同じチェックの ID は 1 行）。見直しが読むチェックはオーケストレーターが、読まないチェックは
 * 受け口が書くので、文を 1 つにする
 */
export function checkResultStatement(
  repository: string,
  f: CheckFact,
): { sql: string; params: (string | number | null)[] } {
  return {
    sql: `INSERT INTO check_results
           (repository, id, pr, sha, name, app_slug, conclusion, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
    params: [
      repository,
      f.id,
      f.pr,
      f.sha,
      f.name,
      f.appSlug,
      f.conclusion,
      f.startedAt,
      f.completedAt,
    ],
  };
}

/** human: GitHub の User・other: ほかの bot など */
type ReviewerKind = "pullfrog" | "human" | "other";

/**
 * pull_request_review の submitted だけ。blocking・nonblocking・parsed は countFindings の答え（本文のある Pullfrog のレビュー
 * だけ。ほかは null）
 */
export type ReviewFact = {
  kind: "review";
  id: number;
  pr: number;
  issue: number | null;
  sha: string | null;
  reviewer: string | null;
  reviewerKind: ReviewerKind;
  state: string | null;
  blocking: number | null;
  nonblocking: number | null;
  parsed: 0 | 1 | null;
  submittedAt: number | null;
};

export type PrFact = PullFact | CheckFact | ReviewFact;

type RevisionKey = { pr: number; sha: string };

/** parsed が 0 のときは、読めない書式なので件数を null にする（0 件と区別する） */
type Findings = { blocking: number | null; nonblocking: number | null; parsed: 0 | 1 };

/** このリポジトリのブランチで、設定の形に合う PR だけ。fork は null */
const pullBranch = (pull: Pull | null, naming: Naming) =>
  ownPull(pull) ? matchBranch(pull?.head.ref, naming) : null;

/** このリポジトリのブランチで、設定の形に合う PR だけ。fork は null */
const pullIssue = (pull: Pull | null, naming: Naming): number | null =>
  pullBranch(pull, naming)?.issue ?? null;

/**
 * github_events.sha。pull_request は PR の頭・check_run と check_suite は head_sha・pull_request_review はレビューの対象の
 * commit（commit_id）
 */
export function eventSha(event: string, payload: unknown): string | null {
  const p = readEvent(payload);
  switch (event) {
    case "pull_request": {
      return p.pull_request.head.sha;
    }
    case "check_run": {
      return p.check_run?.head_sha ?? null;
    }
    case "check_suite": {
      return p.check_suite.head_sha;
    }
    case "pull_request_review": {
      return p.review.commit_id;
    }
    default: {
      return null;
    }
  }
}

/** github_events の additions・deletions・changed_files。pull_request のほかは null */
export function eventDiffSize(
  event: string,
  payload: unknown,
): { additions: number | null; deletions: number | null; changedFiles: number | null } {
  const pull = readEvent(event === "pull_request" ? payload : null).pull_request;
  return { additions: pull.additions, deletions: pull.deletions, changedFiles: pull.changed_files };
}

function readyAtOf(action: string | null, pull: Pull): number | null {
  if (action === "ready_for_review") return pull.updated_at;
  return action === "opened" && pull.draft === false ? pull.created_at : null;
}

/** ブランチの名前から決まる欄。形に無い login・remake は、欄ごと入れない */
function branchFacts(
  pull: Pull,
  naming: Naming,
): Pick<PullFact, "issue" | "branchLogin" | "branchRemake"> {
  const branch = pullBranch(pull, naming);
  if (branch === null) return { issue: null };
  return {
    issue: branch.issue,
    ...(branch.login == null ? {} : { branchLogin: branch.login }),
    ...(branch.remake == null ? {} : { branchRemake: branch.remake }),
  };
}

function pullFact(p: GithubEvent, naming: Naming): PullFact | null {
  const pull = p.pull_request;
  const pr = pull.number;
  if (pr === null) return null;
  const action = p.action;
  const merged = pull.merged === true;
  const createdAt = pull.created_at;
  const updatedAt = pull.updated_at;
  return {
    kind: "pull",
    pr,
    ...branchFacts(pull, naming),
    headRef: pull.head.ref,
    headSha: pull.head.sha,
    author: pull.user.login,
    open: pull.state === undefined ? action !== "closed" : pull.state === "open",
    openedAt: createdAt,
    readyAt: readyAtOf(action, pull),
    mergedAt: merged ? pull.merged_at : null,
    closedAt: pull.closed_at,
    mergeSha: merged ? pull.merge_commit_sha : null,
    additions: pull.additions,
    deletions: pull.deletions,
    changedFiles: pull.changed_files,
    updatedAt,
    ...(pull.base.ref === null ? {} : { baseRef: pull.base.ref }),
    ...(typeof pull.draft === "boolean" ? { draft: pull.draft } : {}),
    ...(action === "converted_to_draft" ? { turnedDraft: true as const } : {}),
  };
}

/** マージの列のチェックの題。ほかのチェックと、題の無いチェックには、欄ごと入れない */
function queueTitle(name: string, run: CheckRun, naming: Naming): Pick<CheckFact, "title"> {
  const title = isQueueCheck(name, naming.mergeQueue) ? run.output.title : null;
  return title === null ? {} : { title };
}

function checkFact(p: GithubEvent, naming: Naming): CheckFact | null {
  if (p.action !== "completed") return null;
  const run = p.check_run;
  if (run === null) return null;
  const { id, name } = run;
  if (id === null || name === null) return null;
  const first = run.pull_requests[0] ?? null;
  return {
    kind: "check",
    id,
    pr: first?.number ?? null,
    issue: pullIssue(first, naming),
    sha: run.head_sha,
    name,
    appSlug: run.app.slug,
    conclusion: run.conclusion,
    startedAt: run.started_at,
    completedAt: run.completed_at,
    ...queueTitle(name, run, naming),
  };
}

/** login は大文字と小文字を区別しないので、そろえて比べる */
export function reviewerKind(user: unknown): ReviewerKind {
  return kindOf(v.parse(userShape, user));
}

function kindOf(user: Review["user"]): ReviewerKind {
  const login = user.login;
  if (login !== null && login.toLowerCase() === PULLFROG_REVIEWER) return "pullfrog";
  return user.type === "User" ? "human" : "other";
}

/** 数えないレビューの件数。読めない書式（parsed が 0）と分ける */
const UNCOUNTED = { blocking: null, nonblocking: null, parsed: null };

function reviewFact(p: GithubEvent, naming: Naming): ReviewFact | null {
  if (p.action !== "submitted") return null;
  const review = p.review;
  const reviewId = review.id;
  const pull = p.pull_request;
  const pr = pull.number;
  if (reviewId === null || pr === null) return null;
  const kind = kindOf(review.user);
  // 本文の無い Pullfrog のレビュー（スレッドへの返事）は、判定のレビューではないので数えない
  const body = review.body ?? "";
  const findings = kind === "pullfrog" && body.trim() !== "" ? countFindings(body) : UNCOUNTED;
  const state = review.state;
  return {
    kind: "review",
    id: reviewId,
    pr,
    issue: pullIssue(pull, naming),
    sha: review.commit_id,
    reviewer: review.user.login,
    reviewerKind: kind,
    state: state === null ? null : state.toLowerCase(),
    blocking: findings.blocking,
    nonblocking: findings.nonblocking,
    parsed: findings.parsed,
    submittedAt: review.submitted_at,
  };
}

/**
 * fork から出た PR も残す（番は動かさないが、事実としては起きた）。Issue は、このリポジトリのブランチから引けたときだけ
 */
export function prFact(
  event: string,
  payload: unknown,
  naming: Naming = DEFAULT_NAMING,
): PrFact | null {
  const p = readEvent(payload);
  switch (event) {
    case "pull_request": {
      return pullFact(p, naming);
    }
    case "check_run": {
      return checkFact(p, naming);
    }
    case "pull_request_review": {
      return reviewFact(p, naming);
    }
    default: {
      return null;
    }
  }
}

export function revisionOf(fact: PrFact): RevisionKey | null {
  const sha = fact.kind === "pull" ? fact.headSha : fact.sha;
  return fact.pr !== null && sha !== null ? { pr: fact.pr, sha } : null;
}

/**
 * `/done` を受けた後も、その回が積んだ版として数える長さ。Routine は commit を送ってすぐに `/done` を呼ぶ
 * （docs/jobs/fix.md の 7）ので、PR の出来事（opened・synchronize）の Webhook は `/done` の後に届くことが多い
 */
export const REVISION_GRACE_MS = 10 * 60_000;

export type RunDone = { run: number; outcome: string; at: number };

const PUSHING_OUTCOMES = new Set(["pr-created", "fixed"]);

/** commit を積んで終わった回の `/done` から、猶予の内か */
const pushedJustBefore = (done: RunDone, seenAt: number): boolean =>
  PUSHING_OUTCOMES.has(done.outcome) && seenAt >= done.at && seenAt - done.at <= REVISION_GRACE_MS;

/** pushes: commit を積む仕事か（レビューの起こし直しは commit を積まない） */
export type CurrentRun = { run: number; claimedAt: number | null; open: boolean; pushes: boolean };

/**
 * 版を積んだ回。その commit を最初に見た（seenAt）ときに、
 * 1. Issue のいちばん新しい回が commit を積む仕事で、まだ終わらず取られていれば、その回（seenAt より後に取られたなら null。
 *    レビューの起こし直しの回の間に積まれた commit は、人が積んだものとして、どの回にもしない）。
 * 2. そうでなくても、いちばん新しい回が `pr-created`・`fixed` で終わり、その `/done` から REVISION_GRACE_MS の内なら、その回
 *    （Routine が送った commit の Webhook が `/done` の後に届いた。次の回が始まっていれば数えない）。
 * それ以外は null（Issue を引けない・オーケストレーターの知らない Issue・取られる前・人が後から積んだ commit）
 */
export function revisionRun(
  current: CurrentRun | null,
  done: RunDone | null = null,
  seenAt = 0,
): number | null {
  if (current === null) return null;
  // 受け箱の渡し直しで遅れて届き、その出来事を受けた後に今の回が取られたなら、今の回の版ではない
  if (current.open && current.claimedAt !== null) {
    if (!current.pushes) return null;
    return current.claimedAt <= seenAt ? current.run : null;
  }
  if (done !== null && done.run === current.run && pushedJustBefore(done, seenAt)) return done.run;
  return null;
}

/** 見出し（`#` で始まる行） */
const HEADING = /^#{1,6}\s(.*)$/u;
/** 上の段の項目（字下げの無い `- `・`* `・`1. `） */
const ITEM = /^(?:[-*]|\d+\.)\s+\S/u;

/** 見出しの下の、上の段の項目の数 */
function itemsUnder(lines: readonly string[], heading: RegExp): number | null {
  return sectionUnder(lines, heading)?.filter((line) => ITEM.test(line)).length ?? null;
}

/** 見出しの下の行（次の見出し・HTML のコメントまで） */
function sectionUnder(lines: readonly string[], heading: RegExp): string[] | null {
  const start = lines.findIndex((line) => {
    const text = HEADING.exec(line.trim())?.[1];
    return text !== undefined && heading.test(text.trim());
  });
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => HEADING.test(line.trim()) || line.startsWith("<!--"));
  return end === -1 ? rest : rest.slice(0, end);
}

/** 止めない指摘の項目の文（字下げした補足も含む）。数え方は countFindings と同じ */
export function nonblockingItems(body: string): string[] {
  const items: string[] = [];
  for (const line of sectionUnder(body.replaceAll(/\r\n?/gu, "\n").split("\n"), NONBLOCKING) ??
    []) {
    if (ITEM.test(line)) items.push(line);
    else if (items.length > 0) items.push(`${items.pop()}\n${line}`);
  }
  return items;
}

const NONBLOCKING = /^non[- ]?blocking\b/iu;
const BLOCKING = /^blocking\b/iu;
/** 頭の引用（`> `）の 1 行めの印 */
const CLEAR = /^(?:✅|ℹ️|ℹ|P2\b)/u;
const IMPORTANT = /^(?:\[!(?:IMPORTANT|CAUTION|WARNING)\]|P[01]\b)/iu;
/** 2026-12-25 からの書式は、印を画像で置く。印の名前は alt にある */
const BADGE = /^(?:<a [^>]*>)?<picture>.*?\balt="(?<alt>[^"]+)".*?<\/picture>(?:<\/a>)?\s*/u;

/** 本文の頭の引用（空の行は飛ばす）。引用で始まらなければ空 */
function quoteAtTop(lines: readonly string[]): string[] {
  const quote: string[] = [];
  const first = lines.findIndex((line) => line.trim() !== "");
  for (const line of lines.slice(Math.max(first, 0))) {
    const text = /^>\s?(.*)$/u.exec(line.trim())?.[1];
    if (text === undefined) break;
    quote.push(text.trim());
  }
  return quote;
}

/**
 * Pullfrog のレビューの本文から、止める指摘と止めない指摘の件数を数える（本文は残さない）。
 * 止める指摘の件数は、本文の頭の要約の行の数で近く数えたもの（行の指摘そのものは数えない。下の書式）。
 * 書式（このリポジトリの PR の本物のレビューを見て決めた）:
 * - 本文は、頭の引用（`> `）で始まる。1 行めが `✅`・`ℹ️` なら、止める指摘は 0。
 *   `[!IMPORTANT]`（`CAUTION`・`WARNING` も）なら、止める指摘がある。指摘そのものは行の指摘（P1 など）に書かれ、本文には、
 *   続く引用の行に 1 つずつ短く書かれるので、その行の数を止める指摘の数にする（`### Blocking` の見出しがあれば、その下の項目の数）。
 *   印が画像の書式では、alt の `P2`・`✅` を止める指摘 0、`P0`・`P1` を止める指摘ありと読む（要約は印と同じ行に書かれる）。
 * - 止めない指摘は、`### Non-blocking` の見出しの下の、上の段の項目の数（見出しが無ければ 0）。
 * - 頭の引用が無い・印が分からない書式は、読めないとして件数を null、parsed を 0 にする。
 */
export function countFindings(body: unknown): Findings {
  const unreadable: Findings = { blocking: null, nonblocking: null, parsed: 0 };
  if (!v.is(v.string(), body)) return unreadable;
  const lines = body.replaceAll(/\r\n?/gu, "\n").split("\n");
  const quote = quoteAtTop(lines);
  const head = (quote[0] ?? "").replace(BADGE, "$<alt> ");
  const nonblocking = itemsUnder(lines, NONBLOCKING) ?? 0;
  if (CLEAR.test(head)) return { blocking: 0, nonblocking, parsed: 1 };
  if (IMPORTANT.test(head)) {
    const listed = itemsUnder(lines, BLOCKING);
    const summary = [head.replace(IMPORTANT, ""), ...quote.slice(1)].filter(
      (line) => line.trim() !== "",
    ).length;
    const blocking = listed !== null && listed > 0 ? listed : summary;
    return blocking > 0 ? { blocking, nonblocking, parsed: 1 } : unreadable;
  }
  return unreadable;
}
