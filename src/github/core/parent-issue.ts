import * as v from "valibot";

import { intAtLeast, positiveInt, record } from "../../flow/core/schema.ts";
import { id, nested, orNull, present, read, rows, text } from "./schema.ts";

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

const closedIssueShape = record({
  action: text,
  issue: record({
    number: id,
    /** 欄が無い（Webhook に載らない）ことと、null（親が無い）ことを分けて読む */
    parent_issue_url: v.optional(v.unknown()),
  }),
});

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

/** 係の流れのラベルを持つ Issue は、流れ（flow.json）に任せて触らない */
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

/** 親に残す理由 */
export const parentCloseComment = (child: number): string =>
  `子の Issue #${child} が閉じ、子の Issue がすべて閉じたので、この Issue を閉じます。`;
