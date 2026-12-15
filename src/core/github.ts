import { CI_CHECK_NAMES, REFINE_LABEL } from "./rules.ts";
import type { TurnEvent } from "./types.ts";

/**
 * GitHub の出来事から残す項目。本文・コメントの文・タイトルは持たない。
 * issue と pr は、出来事が指す Issue・PR の番号（どちらか、または両方が null）。
 * label は、ラベルを付けた・外した出来事のラベルの名前。checkName・checkConclusion は、チェックの名前と結論。
 * reviewState は、レビューの種類（approved・changes_requested・commented）。merged は、PR を閉じた出来事でマージされたか。
 */
export type GithubRecord = {
  event: string;
  action: string | null;
  issue: number | null;
  pr: number | null;
  label: string | null;
  checkName: string | null;
  checkConclusion: string | null;
  reviewState: string | null;
  merged: boolean | null;
  sender: string | null;
};

/** Issue の種類・リスク・難しさのラベル（接頭辞を外した値。同じ接頭辞が 2 つ以上あれば「,」でつなぐ。無ければ null） */
export type TaskLabels = {
  issue: number;
  type: string | null;
  risk: string | null;
  difficulty: string | null;
};

/** 番の出来事と、それが指す Issue の番号 */
export type IssueTurnEvent = { issue: number; event: TurnEvent };

const READY_LABEL = "status:ready";
const BLOCKED_LABEL = "status:blocked-question";
/** 割り当ての Routine が切るブランチ（`claude/issue-<番号>` で始まる）。PR から Issue を引くのに使う */
const ISSUE_BRANCH = /^claude\/issue-(\d+)(?:[-/]|$)/;
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out"]);

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const at = (v: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((cur, key) => obj(cur)?.[key], v);

/** チェック（check_run・check_suite）が付いた PR の番号（最初の 1 つ） */
function checkPr(check: Json | null): number | null {
  const prs = check?.["pull_requests"];
  return Array.isArray(prs) ? num(at(prs[0], "number")) : null;
}

/** 出来事が指す Issue・PR の番号。issue_comment は、PR へのコメントなら PR の番号にする */
function numbers(event: string, payload: Json): { issue: number | null; pr: number | null } {
  const pr = num(at(payload, "pull_request", "number"));
  if (pr !== null) return { issue: null, pr };
  const issue = num(at(payload, "issue", "number"));
  if (issue !== null) {
    const isPr = event === "issue_comment" && obj(at(payload, "issue", "pull_request")) !== null;
    return isPr ? { issue: null, pr: issue } : { issue, pr: null };
  }
  const check = obj(payload["check_run"]) ?? obj(payload["check_suite"]);
  return { issue: null, pr: checkPr(check) };
}

/**
 * GitHub の出来事（`X-GitHub-Event` の値と、本文の JSON）から、残す項目だけを取り出す。
 * 本文・コメントの文・タイトルは読まない。形が合わない値は null にする。
 */
export function githubRecord(event: string, payload: unknown): GithubRecord {
  const p = obj(payload) ?? {};
  const checkRun = obj(p["check_run"]);
  const checkSuite = obj(p["check_suite"]);
  return {
    event,
    action: str(p["action"]),
    ...numbers(event, p),
    label: str(at(p, "label", "name")),
    checkName: str(checkRun?.["name"]) ?? str(at(checkSuite, "app", "slug")),
    checkConclusion: str(checkRun?.["conclusion"]) ?? str(checkSuite?.["conclusion"]),
    reviewState: str(at(p, "review", "state")),
    merged:
      event === "pull_request" && p["action"] === "closed"
        ? bool(at(p, "pull_request", "merged"))
        : null,
    sender: str(at(p, "sender", "login")),
  };
}

function pick(names: string[], prefix: string): string | null {
  const values = names
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length))
    .sort();
  return values.length > 0 ? values.join(",") : null;
}

/**
 * Issue の出来事（issues）なら、その時点の Issue の種類・リスク・難しさのラベルを写す。ほかの出来事は null。
 * PR の出来事は、PR に付いたラベルなので写さない。
 */
export function taskLabels(event: string, payload: unknown): TaskLabels | null {
  if (event !== "issues") return null;
  const issue = obj(at(payload, "issue"));
  const number = num(issue?.["number"]);
  if (number === null) return null;
  const raw = issue?.["labels"];
  const names = Array.isArray(raw)
    ? raw.map((label) => str(at(label, "name"))).filter((n): n is string => n !== null)
    : [];
  return {
    issue: number,
    type: pick(names, "type:"),
    risk: pick(names, "risk:"),
    difficulty: pick(names, "difficulty:"),
  };
}

/** PR のブランチの名前から Issue の番号を引く（`claude/issue-<番号>` で始まらなければ null） */
export function issueOfBranch(ref: unknown): number | null {
  const match = typeof ref === "string" ? ISSUE_BRANCH.exec(ref) : null;
  return match ? num(Number(match[1])) : null;
}

/** Issue に付いているラベルの名前（Issue の出来事の本文の issue.labels） */
function issueLabelNames(p: Json): string[] {
  const raw = at(p, "issue", "labels");
  return Array.isArray(raw)
    ? raw.map((label) => str(at(label, "name"))).filter((n): n is string => n !== null)
    : [];
}

function fromIssues(p: Json, time: number): IssueTurnEvent | null {
  const issue = num(at(p, "issue", "number"));
  if (issue === null) return null;
  const action = p["action"];
  const label = str(at(p, "label", "name"));
  if (action === "opened" && issueLabelNames(p).includes(REFINE_LABEL)) {
    return { issue, event: { type: "refine", at: time } };
  }
  if (action === "labeled" && label === REFINE_LABEL) {
    return { issue, event: { type: "refine", at: time } };
  }
  if (action === "unlabeled" && label === REFINE_LABEL) {
    return { issue, event: { type: "unrefine", at: time } };
  }
  if (action === "labeled" && label === READY_LABEL)
    return { issue, event: { type: "ready", at: time } };
  if (action === "unlabeled" && label === READY_LABEL) {
    return { issue, event: { type: "unready", at: time } };
  }
  if (action === "labeled" && label === BLOCKED_LABEL) {
    return { issue, event: { type: "blocked", at: time } };
  }
  if (action === "closed") return { issue, event: { type: "closed", at: time } };
  return null;
}

function fromPullRequest(p: Json, time: number): IssueTurnEvent | null {
  const issue = issueOfBranch(at(p, "pull_request", "head", "ref"));
  if (issue === null) return null;
  const action = p["action"];
  if (action === "opened") return { issue, event: { type: "pr-opened", at: time } };
  if (action === "ready_for_review") return { issue, event: { type: "pr-ready", at: time } };
  if (action === "closed" && at(p, "pull_request", "merged") === true) {
    return { issue, event: { type: "merged", at: time } };
  }
  return null;
}

function fromCheckRun(p: Json, time: number): IssueTurnEvent | null {
  const run = obj(p["check_run"]);
  if (p["action"] !== "completed" || !FAILED_CONCLUSIONS.has(str(run?.["conclusion"]) ?? "")) {
    return null;
  }
  if (!CI_CHECK_NAMES.includes(str(run?.["name"]) ?? "")) return null;
  const prs = run?.["pull_requests"];
  const issue = Array.isArray(prs)
    ? (prs.map((pr) => issueOfBranch(at(pr, "head", "ref"))).find((n) => n !== null) ?? null)
    : null;
  return issue === null ? null : { issue, event: { type: "ci-failed", at: time } };
}

function fromReview(p: Json, time: number): IssueTurnEvent | null {
  const issue = issueOfBranch(at(p, "pull_request", "head", "ref"));
  if (issue === null || p["action"] !== "submitted") return null;
  if (at(p, "review", "state") === "changes_requested") {
    return { issue, event: { type: "review-changes", at: time } };
  }
  return null;
}

/**
 * GitHub の出来事を、指揮が受ける番の出来事に直す。直せない出来事は null（「無し」）。time は出来事の時刻（UNIX 時刻のミリ秒。受け口は githubEventTime、読めなければ受けた時刻を渡す）。
 * - issues: status:ready を付けた → ready、外した → unready、status:blocked-question を付けた → blocked、閉じた → closed、
 *   refine:auto を付けた・付けて開いた → refine、外した → unrefine
 * - pull_request: 開いた → pr-opened、Ready にした → pr-ready、マージされた → merged
 * - check_run: CI のチェック（rules.ts の CI_CHECK_NAMES）が終わって failure か timed_out → ci-failed。ほかの名前のチェックは直さない
 * - pull_request_review: 変更を求めた → review-changes
 * PR から Issue は、PR のブランチの名前（`claude/issue-<番号>`）で引く（チェックは、付いた PR のうち引けた最初のもの）。引けなければ null。
 * 通ったレビュー（review-passed）は、人が確かめる PR かを出来事だけでは決められないので、直さない。
 */
export function toTurnEvent(event: string, payload: unknown, time: number): IssueTurnEvent | null {
  const p = obj(payload);
  if (p === null) return null;
  switch (event) {
    case "issues":
      return fromIssues(p, time);
    case "pull_request":
      return fromPullRequest(p, time);
    case "check_run":
      return fromCheckRun(p, time);
    case "pull_request_review":
      return fromReview(p, time);
    default:
      return null;
  }
}

const isoTime = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/**
 * GitHub で出来事が起きた時刻（UNIX 時刻のミリ秒。GitHub の本文の時刻なので秒の精度）。読めなければ null。
 * 受けた時刻ではなくこちらを番の出来事の時刻に使うのは、送り直し（GitHub の再配送を含む）・届く順の入れ替わりでも、
 * 出来事の前後が変わらないようにするため（src/core/order.ts の決まりで、古い出来事を捨てる）。
 * - issues: 閉じた → issue.closed_at、ほか → issue.updated_at
 * - pull_request: 開いた → pull_request.created_at、マージされた → merged_at、ほか → updated_at
 * - check_run: check_run.completed_at
 * - pull_request_review: review.submitted_at
 */
export function githubEventTime(event: string, payload: unknown): number | null {
  const p = obj(payload);
  if (p === null) return null;
  const action = p["action"];
  switch (event) {
    case "issues":
      return (
        (action === "closed" ? isoTime(at(p, "issue", "closed_at")) : null) ??
        isoTime(at(p, "issue", "updated_at"))
      );
    case "pull_request": {
      const key =
        action === "opened"
          ? "created_at"
          : action === "closed" && at(p, "pull_request", "merged") === true
            ? "merged_at"
            : "updated_at";
      return isoTime(at(p, "pull_request", key)) ?? isoTime(at(p, "pull_request", "updated_at"));
    }
    case "check_run":
      return isoTime(at(p, "check_run", "completed_at"));
    case "pull_request_review":
      return isoTime(at(p, "review", "submitted_at"));
    default:
      return null;
  }
}
