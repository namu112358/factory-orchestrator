import { PULLFROG_REVIEWER } from "../../flow/core/rules.ts";
import {
  DEFAULT_NAMING,
  isQueueCheck,
  matchBranch,
  type Naming,
} from "../../repository/core/naming.ts";
/**
 * PR・PR の版（頭の commit）・チェック・レビューの事実を、GitHub の出来事から取り出す。
 * 本文・コメントの文・タイトルは持たない（Pullfrog のレビューの本文は、指摘の件数を数えるのに読むだけで、残さない）。
 * 時刻は本文の時刻（UNIX 時刻のミリ秒）。
 */
import { isOwnPull } from "./github.ts";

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
};

/**
 * check_run の completed だけ。title は、マージの列のチェック（naming.ts の queueCheck）の題（`output.title`）だけ残す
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

/** human: GitHub の User・other: ほかの bot など */
export type ReviewerKind = "pullfrog" | "human" | "other";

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

export type RevisionKey = { pr: number; sha: string };

/** parsed が 0 のときは、読めない書式なので件数を null にする（0 件と区別する） */
export type Findings = { blocking: number | null; nonblocking: number | null; parsed: 0 | 1 };

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
/** 1 以上の整数 */
const id = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
/** 0 以上の整数 */
const size = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
const at = (v: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((cur, key) => obj(cur)?.[key], v);
const time = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/** このリポジトリのブランチで、設定の形に合う PR だけ。fork は null */
const pullBranch = (pull: unknown, naming: Naming) =>
  isOwnPull(pull) ? matchBranch(at(pull, "head", "ref"), naming) : null;

/** このリポジトリのブランチで、設定の形に合う PR だけ。fork は null */
const pullIssue = (pull: unknown, naming: Naming): number | null =>
  pullBranch(pull, naming)?.issue ?? null;

/**
 * github_events.sha。pull_request は PR の頭・check_run と check_suite は head_sha・pull_request_review はレビューの対象の
 * commit（commit_id）
 */
export function eventSha(event: string, payload: unknown): string | null {
  switch (event) {
    case "pull_request": {
      return str(at(payload, "pull_request", "head", "sha"));
    }
    case "check_run": {
      return str(at(payload, "check_run", "head_sha"));
    }
    case "check_suite": {
      return str(at(payload, "check_suite", "head_sha"));
    }
    case "pull_request_review": {
      return str(at(payload, "review", "commit_id"));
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
  const pull = event === "pull_request" ? at(payload, "pull_request") : null;
  return {
    additions: size(at(pull, "additions")),
    deletions: size(at(pull, "deletions")),
    changedFiles: size(at(pull, "changed_files")),
  };
}

function pullFact(p: Json, naming: Naming): PullFact | null {
  const pull = obj(p["pull_request"]);
  const pr = id(pull?.["number"]);
  if (pull === null || pr === null) return null;
  const action = p["action"];
  const merged = pull["merged"] === true;
  const createdAt = time(pull["created_at"]);
  const updatedAt = time(pull["updated_at"]);
  const readyAt =
    action === "ready_for_review"
      ? (updatedAt ?? null)
      : action === "opened" && pull["draft"] === false
        ? createdAt
        : null;
  const branch = pullBranch(pull, naming);
  return {
    kind: "pull",
    pr,
    issue: branch?.issue ?? null,
    headRef: str(at(pull, "head", "ref")),
    ...(branch?.login == null ? {} : { branchLogin: branch.login }),
    ...(branch?.remake == null ? {} : { branchRemake: branch.remake }),
    headSha: str(at(pull, "head", "sha")),
    author: str(at(pull, "user", "login")),
    open: pull["state"] === undefined ? action !== "closed" : pull["state"] === "open",
    openedAt: createdAt,
    readyAt,
    mergedAt: merged ? time(pull["merged_at"]) : null,
    closedAt: time(pull["closed_at"]),
    mergeSha: merged ? str(pull["merge_commit_sha"]) : null,
    ...eventDiffSize("pull_request", p),
    updatedAt,
  };
}

function checkFact(p: Json, naming: Naming): CheckFact | null {
  if (p["action"] !== "completed") return null;
  const run = obj(p["check_run"]);
  const checkId = id(run?.["id"]);
  const name = str(run?.["name"]);
  if (run === null || checkId === null || name === null) return null;
  const prs = run["pull_requests"];
  const first = Array.isArray(prs) ? prs[0] : null;
  const title = isQueueCheck(name, naming) ? str(at(run, "output", "title")) : null;
  return {
    kind: "check",
    id: checkId,
    pr: id(at(first, "number")),
    issue: first === null ? null : pullIssue(first, naming),
    sha: str(run["head_sha"]),
    name,
    appSlug: str(at(run, "app", "slug")),
    conclusion: str(run["conclusion"]),
    startedAt: time(run["started_at"]),
    completedAt: time(run["completed_at"]),
    ...(title === null ? {} : { title }),
  };
}

/** login は大文字と小文字を区別しないので、そろえて比べる */
export function reviewerKind(user: unknown): ReviewerKind {
  const login = str(at(user, "login"));
  if (login !== null && login.toLowerCase() === PULLFROG_REVIEWER) return "pullfrog";
  return str(at(user, "type")) === "User" ? "human" : "other";
}

function reviewFact(p: Json, naming: Naming): ReviewFact | null {
  if (p["action"] !== "submitted") return null;
  const review = obj(p["review"]);
  const reviewId = id(review?.["id"]);
  const pull = obj(p["pull_request"]);
  const pr = id(pull?.["number"]);
  if (review === null || reviewId === null || pr === null) return null;
  const kind = reviewerKind(review["user"]);
  // 本文の無い Pullfrog のレビュー（スレッドへの返事）は、判定のレビューではないので数えない（null。読めない書式と分ける）
  const body = review["body"];
  const blank = typeof body !== "string" || body.trim() === "";
  const findings = kind === "pullfrog" && !blank ? countFindings(body) : null;
  const state = str(review["state"]);
  return {
    kind: "review",
    id: reviewId,
    pr,
    issue: pullIssue(pull, naming),
    sha: str(review["commit_id"]),
    reviewer: str(at(review, "user", "login")),
    reviewerKind: kind,
    state: state === null ? null : state.toLowerCase(),
    blocking: findings?.blocking ?? null,
    nonblocking: findings?.nonblocking ?? null,
    parsed: findings?.parsed ?? null,
    submittedAt: time(review["submitted_at"]),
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
  const p = obj(payload);
  if (p === null) return null;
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

/** pushes: commit を積む仕事か（レビューの起こし直しは commit を積まない） */
export type CurrentRun = { run: number; claimedAt: number | null; open: boolean; pushes: boolean };

/**
 * 版を積んだ回。その commit を最初に見た（seenAt）ときに、
 * 1. Issue のいちばん新しい回が commit を積む仕事で、まだ終わらず取られていれば、その回（seenAt より後に取られたなら null。
 *    レビューの起こし直しの回の間に積まれた commit は、人が積んだものとして、どの回にもしない）。
 * 2. そうでなくても、いちばん新しい回が `pr-created`・`fixed` で終わり、その `/done` から REVISION_GRACE_MS の内なら、その回
 *    （Routine が送った commit の Webhook が `/done` の後に届いた。次の回が始まっていれば数えない）。
 * それ以外は null（Issue を引けない・指揮の知らない Issue・取られる前・人が後から積んだ commit）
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
  if (
    done !== null &&
    done.run === current.run &&
    PUSHING_OUTCOMES.has(done.outcome) &&
    seenAt >= done.at &&
    seenAt - done.at <= REVISION_GRACE_MS
  ) {
    return done.run;
  }
  return null;
}

/** 見出し（`#` で始まる行） */
const HEADING = /^#{1,6}\s+(.*)$/u;
/** 上の段の項目（字下げの無い `- `・`* `・`1. `） */
const ITEM = /^(?:[-*]|\d+\.)\s+\S/u;

/** 見出しの下の、上の段の項目の数（次の見出し・HTML のコメントまで） */
function itemsUnder(lines: readonly string[], heading: RegExp): number | null {
  const start = lines.findIndex((line) => {
    const text = HEADING.exec(line.trim())?.[1];
    return text !== undefined && heading.test(text.trim());
  });
  if (start === -1) return null;
  let n = 0;
  for (const line of lines.slice(start + 1)) {
    if (HEADING.test(line.trim()) || line.startsWith("<!--")) break;
    if (ITEM.test(line)) n++;
  }
  return n;
}

const NONBLOCKING = /^non[- ]?blocking\b/iu;
const BLOCKING = /^blocking\b/iu;
/** 頭の引用（`> `）の 1 行めの印 */
const CLEAR = /^(?:✅|ℹ️|ℹ)/u;
const IMPORTANT = /^\[!(?:IMPORTANT|CAUTION|WARNING)\]/iu;

/**
 * Pullfrog のレビューの本文から、止める指摘と止めない指摘の件数を数える（本文は残さない）。
 * 止める指摘の件数は、本文の頭の要約の行の数で近く数えたもの（行の指摘そのものは数えない。下の書式）。
 * 書式（このリポジトリの PR の本物のレビューを見て決めた）:
 * - 本文は、頭の引用（`> `）で始まる。1 行めが `✅`・`ℹ️` なら、止める指摘は 0。
 *   `[!IMPORTANT]`（`CAUTION`・`WARNING` も）なら、止める指摘がある。指摘そのものは行の指摘（P1 など）に書かれ、本文には、
 *   続く引用の行に 1 つずつ短く書かれるので、その行の数を止める指摘の数にする（`### Blocking` の見出しがあれば、その下の項目の数）。
 * - 止めない指摘は、`### Non-blocking` の見出しの下の、上の段の項目の数（見出しが無ければ 0）。
 * - 頭の引用が無い・印が分からない書式は、読めないとして件数を null、parsed を 0 にする。
 */
export function countFindings(body: unknown): Findings {
  const unreadable: Findings = { blocking: null, nonblocking: null, parsed: 0 };
  if (typeof body !== "string") return unreadable;
  const lines = body.replaceAll(/\r\n?/gu, "\n").split("\n");
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first === -1) return unreadable;
  const quote: string[] = [];
  for (const line of lines.slice(first)) {
    const text = /^>\s?(.*)$/u.exec(line.trim())?.[1];
    if (text === undefined) break;
    quote.push(text.trim());
  }
  const [head] = quote;
  if (head === undefined) return unreadable;
  const nonblocking = itemsUnder(lines, NONBLOCKING) ?? 0;
  if (CLEAR.test(head)) return { blocking: 0, nonblocking, parsed: 1 };
  if (IMPORTANT.test(head)) {
    const listed = itemsUnder(lines, BLOCKING);
    const summary = quote.slice(1).filter((line) => line !== "").length;
    const blocking = listed !== null && listed > 0 ? listed : summary;
    return blocking > 0 ? { blocking, nonblocking, parsed: 1 } : unreadable;
  }
  return unreadable;
}
