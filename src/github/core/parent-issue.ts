import * as v from "valibot";

import { intAtLeast, positiveInt, record } from "../../flow/core/schema.ts";
import { id, isoTime, nested, orNull, present, read, rows, text } from "./schema.ts";

/**
 * 子の Issue が閉じたときに、親を閉じてよいかを確かめる頼み。受け口（ingest）が積み、写しの受け手（dispatch）が親を引いて
 * 書く。両方が読むので、共有の部品に置く
 */

const ParentIssueRequestSchema = record({
  kind: v.literal("parent-issue"),
  child: positiveInt,
});

export type ParentIssueRequest = v.InferOutput<typeof ParentIssueRequestSchema>;

export function isParentIssueRequest(x: unknown): x is ParentIssueRequest {
  return v.is(ParentIssueRequestSchema, x);
}

const childIssue = {
  number: id,
  /** 欄が無い（Webhook に載らない）ことと、null（親が無い）ことを分けて読む */
  parent_issue_url: v.optional(v.unknown()),
};

const closedIssueShape = record({ action: text, issue: record(childIssue) });

/**
 * `issues` の Webhook から積む頼み。`closed` でなければ、または `parent_issue_url` が null（親が無い）なら null。
 * 欄そのものが無いときは、親があるかが分からないので積む（受け手が親を引いて確かめる）
 */
export function parentIssueRequestOf(event: string, payload: unknown): ParentIssueRequest | null {
  if (event !== "issues") return null;
  const p = read(closedIssueShape, payload);
  if (p?.action !== "closed" || p.issue.number === null) return null;
  if (p.issue.parent_issue_url === null) return null;
  return { kind: "parent-issue", child: p.issue.number };
}

const count = orNull(intAtLeast(0));

const parentShape = record({
  number: id,
  state: text,
  body: text,
  labels: rows(nested({ name: text })),
  sub_issues_summary: nested({ total: count, completed: count }),
});

type KeepReason = "not-open" | "no-sub-issues" | "open-sub-issues" | "flow-label" | "unchecked";

type ParentVerdict =
  | { close: true; parent: number }
  | { close: false; reason: "bad-shape" | KeepReason };

/** オーケストレーターの流れのラベルを持つ Issue は、流れ（flow.json）に任せて触らない */
const FLOW_LABEL = /^(?:next|state):/u;

const FENCE = /^(?:`{3}|~{3})/u;

const UNCHECKED = /^[-*+]\s+\[ \]/u;

/** 未チェックの項目が残っているか。コードの囲みの中は、例として写しただけと見て数えない */
export function hasUncheckedItem(body: string | null): boolean {
  let fenced = false;
  for (const line of body?.split("\n") ?? []) {
    const trimmed = line.trim();
    if (FENCE.test(trimmed)) fenced = !fenced;
    else if (!fenced && UNCHECKED.test(trimmed)) return true;
  }
  return false;
}

/** 閉じない理由。どれにも当たらなければ null（閉じる） */
function keepReason(p: v.InferOutput<typeof parentShape>): KeepReason | null {
  const { total, completed } = p.sub_issues_summary;
  const names = p.labels.filter(present).map((l) => l.name ?? "");
  const checks: [boolean, KeepReason][] = [
    [p.state !== "open", "not-open"],
    [total === null || total < 1, "no-sub-issues"],
    [completed !== total, "open-sub-issues"],
    [names.some((name) => FLOW_LABEL.test(name)), "flow-label"],
    [hasUncheckedItem(p.body), "unchecked"],
  ];
  return checks.find(([hit]) => hit)?.[1] ?? null;
}

/** `GET /repos/{owner}/{repo}/issues/{子}/parent` の答えから、親を閉じるか */
export function parentVerdict(json: unknown): ParentVerdict {
  const p = read(parentShape, json);
  if (p === null || p.number === null) return { close: false, reason: "bad-shape" };
  const reason = keepReason(p);
  return reason === null ? { close: true, parent: p.number } : { close: false, reason };
}

/** 仕事を終えずに閉じた理由 */
const DROPPED: ReadonlySet<string> = new Set(["not_planned", "duplicate"]);

const childRows = rows(nested({ number: id, state_reason: text }));

/** `GET /repos/{owner}/{repo}/issues/{親}/sub_issues` の答えから、見送り（not planned）か重複（duplicate）で閉じた子の番号 */
export const droppedChildren = (json: unknown): number[] =>
  v
    .parse(childRows, json)
    .filter(present)
    .flatMap((c) => (DROPPED.has(c.state_reason ?? "") && c.number !== null ? [c.number] : []));

/** 見送った子がある親は、目的を満たしたかが自動では分からないので、閉じずに人に聞く */
export function parentAskComment(dropped: readonly number[]): string {
  const droppedNumbers = dropped.map((n) => `#${n}`).join("・");
  return `子の Issue がすべて閉じましたが、${droppedNumbers} は見送りか重複で閉じています。残りの仕事が無ければ、この Issue を閉じてください。あれば、子の Issue を足してください。`;
}

/** 親に残す理由 */
export const parentCloseComment = (child: number): string =>
  `子の Issue #${child} が閉じ、子の Issue がすべて閉じたので、この Issue を閉じます。`;

/** parentCloseComment の文の形。自動で閉じた親かを、このコメントで見分ける */
const CLOSE_COMMENT =
  /^子の Issue #\d+ が閉じ、子の Issue がすべて閉じたので、この Issue を閉じます。$/u;

/** 開け直す親に残す理由 */
export const parentReopenComment = (child: number): string =>
  `子の Issue #${child} が開いたので、この Issue を開け直します。`;

/**
 * 閉じた親に開いた子ができたときに、親を開け直してよいかを確かめる頼み。受け口（ingest）と毎時の突き合わせ（reconcile）が積み、
 * 写しの受け手（dispatch）が親を引いて書く
 */
const ParentReopenRequestSchema = record({
  kind: v.literal("parent-issue-reopen"),
  child: positiveInt,
});

export type ParentReopenRequest = v.InferOutput<typeof ParentReopenRequestSchema>;

export function isParentReopenRequest(x: unknown): x is ParentReopenRequest {
  return v.is(ParentReopenRequestSchema, x);
}

const reopenEventShape = record({
  action: text,
  issue: nested(childIssue),
  sub_issue: nested({ number: id, state: text }),
  /** 欄が無いことと、形が合わないことを分けずに読む（どちらも親の状態が分からないので積む） */
  parent_issue: nested({ state: text }),
});

const reopenOf = (child: number): ParentReopenRequest => ({ kind: "parent-issue-reopen", child });

/**
 * Webhook から積む頼み。`issues` の `reopened`（`parent_issue_url` が null なら積まない。欄が無ければ積む）と、
 * `sub_issues` の `sub_issue_added`（子が開いていて、親が開いていると分かるときは積まない）。同じ足し込みで届く
 * `parent_issue_added` は、`sub_issue_added` だけで拾うので積まない
 */
export function parentReopenRequestOf(event: string, payload: unknown): ParentReopenRequest | null {
  const p = read(reopenEventShape, payload);
  if (p === null) return null;
  if (event === "issues") return reopenedChild(p);
  return event === "sub_issues" ? addedChild(p) : null;
}

type ReopenEvent = v.InferOutput<typeof reopenEventShape>;

function reopenedChild({ action, issue }: ReopenEvent): ParentReopenRequest | null {
  if (action !== "reopened" || issue.number === null) return null;
  return issue.parent_issue_url === null ? null : reopenOf(issue.number);
}

function addedChild({ action, sub_issue, parent_issue }: ReopenEvent): ParentReopenRequest | null {
  if (action !== "sub_issue_added" || parent_issue.state === "open") return null;
  return sub_issue.number !== null && sub_issue.state === "open"
    ? reopenOf(sub_issue.number)
    : null;
}

const reopenParentShape = record({
  number: id,
  state: text,
  state_reason: text,
  closed_at: isoTime,
  labels: rows(nested({ name: text })),
  sub_issues_summary: nested({ total: count, completed: count }),
});

const commentRows = rows(record({ body: text, created_at: isoTime }));

type StayReason =
  | "not-closed"
  | "not-completed"
  | "flow-label"
  | "no-open-sub-issues"
  | "closed-by-hand";

type ReopenCheck =
  | { ok: true; parent: number; closedAt: number | null }
  | { ok: false; reason: "bad-shape" | StayReason };

type ReopenVerdict =
  | { reopen: true; parent: number }
  | { reopen: false; reason: "bad-shape" | StayReason };

/** オーケストレーターはコメントを書いてすぐ閉じる。人が手で閉じた親では、自動コメントと閉じた時刻がこの幅に収まらない */
export const CLOSE_COMMENT_WINDOW_MS = 600_000;

/**
 * `GET /repos/{owner}/{repo}/issues/{子}/parent` の答えのうち、コメントを読まずに分かる条件（閉じている・completed・
 * 流れのラベルが無い・開いた子がある）。当たれば、自動で閉じたかを確かめる材料（親の番号と閉じた時刻）を返す
 */
export function reopenCheck(json: unknown): ReopenCheck {
  const p = read(reopenParentShape, json);
  if (p === null || p.number === null) return { ok: false, reason: "bad-shape" };
  const { total, completed } = p.sub_issues_summary;
  const names = p.labels.filter(present).map((l) => l.name ?? "");
  const checks: [boolean, StayReason][] = [
    [p.state !== "closed", "not-closed"],
    [p.state_reason !== "completed", "not-completed"],
    [names.some((name) => FLOW_LABEL.test(name)), "flow-label"],
    [total === null || completed === null || total <= completed, "no-open-sub-issues"],
  ];
  const hit = checks.find(([h]) => h)?.[1];
  return hit === undefined
    ? { ok: true, parent: p.number, closedAt: p.closed_at }
    : { ok: false, reason: hit };
}

/** 親のコメントを読み始める時刻（閉じた時刻の CLOSE_COMMENT_WINDOW_MS 前）。閉じた時刻が無ければ null */
export const reopenCommentsSince = (closedAt: number | null): string | null =>
  closedAt === null ? null : new Date(closedAt - CLOSE_COMMENT_WINDOW_MS).toISOString();

type CommentRow = v.InferOutput<typeof commentRows>[number];

/** 自動で閉じた印: parentCloseComment の形のコメントが、閉じた時刻以前・CLOSE_COMMENT_WINDOW_MS 以内に書かれた */
function isCloseComment(c: CommentRow, closedAt: number): boolean {
  if (c?.created_at === null || c?.created_at === undefined) return false;
  const age = closedAt - c.created_at;
  return age >= 0 && age <= CLOSE_COMMENT_WINDOW_MS && CLOSE_COMMENT.test(c.body?.trim() ?? "");
}

function closedByFactory(closedAt: number | null, comments: unknown): boolean {
  if (closedAt === null) return false;
  return v.parse(commentRows, comments).some((c) => isCloseComment(c, closedAt));
}

/**
 * 親を開け直すか（parentVerdict と対）。parent は `GET /issues/{子}/parent` の答え、comments は親のコメントの一覧。
 * 自動で completed で閉じ、流れのラベルを持たず、開いた子がある親だけを開け直す
 */
export function reopenVerdict(parent: unknown, comments: unknown): ReopenVerdict {
  const check = reopenCheck(parent);
  if (!check.ok) return { reopen: false, reason: check.reason };
  return closedByFactory(check.closedAt, comments)
    ? { reopen: true, parent: check.parent }
    : { reopen: false, reason: "closed-by-hand" };
}
