import * as v from "valibot";

import { type AutoStage, autoStageOf, startsPerDayOf } from "../../flow/core/auto-stage.ts";
import { approvalModeOf, reviewScopeOf } from "../../flow/core/change-class.ts";
import { intAtLeast, record } from "../../flow/core/schema.ts";
import { parseSettings } from "../../repository/core/registry.ts";

/** 「レビューする対象」。人の確認が多い順で、前の値は、後の値の確認をすべて含む（docs/design/console.md） */
const REVIEW_TARGETS = ["all", "behavior", "high-risk", "irreversible"] as const;
const target = v.picklist(REVIEW_TARGETS);
type ReviewTarget = v.InferOutput<typeof target>;

/** 支払い先の上限の確かめと、1 日に自動で始める数の上限が要る段か */
const asksLimits = (one: ReviewTarget): boolean => one === "high-risk" || one === "irreversible";

const changeFields = record({
  repository: v.string(),
  target,
  /** 画面に出ていた、台帳の値。違っていたら、何から何へ変えるのかを人が見誤っているので、書かない */
  shown: v.nullable(v.string()),
  /** 支払い先の上限の 3 つを、人が確かめたか */
  limits_checked: v.boolean(),
  /** 1 日に自動で始める数の上限。null なら、今の値を変えない */
  per_day: v.nullable(intAtLeast(1)),
  /** 画面に出ていた上限。違っていたら、増えるのか減るのかを人が見誤っているので、書かない */
  shown_per_day: v.nullable(v.number()),
});
// 上限の効かない段では受けない（入れたつもりで、何も変わらないままになる）
const changeSchema = v.pipe(
  changeFields,
  v.check((asked) => asked.per_day === null || asksLimits(asked.target)),
);

export type TargetChange = v.InferOutput<typeof changeSchema>;

export function parseTargetChange(body: unknown): TargetChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

export type SavedTarget = {
  /** 台帳の値そのまま */
  value: string | null;
  /** 当たる段。null は、まだ選んでいないか、読めない（unread） */
  target: ReviewTarget | null;
  /** 前の値の自律型で、支払い先の上限を確かめていないので、「高危険度のみ」でも費用が増える PR が待つ */
  costs_wait: boolean;
  /** 1 日に自動で始める数の上限。null は、1 以上の整数の上限が無い */
  per_day: number | null;
  /** 計画・分割・実装を、人に聞かずにどこまで始めるか。unread のときは当てにしない */
  auto_start: AutoStage;
  unread: boolean;
};

/** 前の Merge Mode の値（慎重型と自律型）が当たる段 */
const FORMER: ReadonlyMap<string, ReviewTarget> = new Map([
  ["hitl", "behavior"],
  ["hotl", "high-risk"],
]);

export function savedTarget(settings: string): SavedTarget & { malformed: boolean } {
  const { settings: saved, ignored, malformed } = parseSettings(settings);
  const value = saved["MERGE_MODE"] ?? null;
  const current = v.safeParse(target, value);
  const perDay = saved["AUTO_START_PER_DAY"];
  const scope = reviewScopeOf(approvalModeOf(saved["MERGE_MODE"], saved["COSTS_CAPPED"]));
  const found = current.success ? current.output : (FORMER.get(value ?? "") ?? null);
  return {
    value,
    target: found,
    // 本体の Worker（approvalModeOf）と同じく、"true" だけを入と読む
    costs_wait: value === "hotl" && saved["COSTS_CAPPED"] !== "true",
    per_day: startsPerDayOf(perDay),
    auto_start: autoStageOf(scope, perDay),
    unread: malformed || ignored.includes("MERGE_MODE") || (value !== null && found === null),
    malformed,
  };
}

/**
 * 支払い先の上限を確かめてからでないと、書けないか。新しい値どうしで確認が増えるときだけは要らない。
 * 前の値からは、費用を任せていた自律型でも確かめ直す（確かめた記録が、新しい値には無いため）
 */
export function needsLimitsCheck(from: string | null, to: ReviewTarget): boolean {
  if (!asksLimits(to)) return false;
  const before = REVIEW_TARGETS.findIndex((one) => one === from);
  return before <= REVIEW_TARGETS.indexOf(to);
}

/** 人に確かめてもらわずに書けない要求を、断る文にする（書けるなら null） */
export function missingCheck(
  saved: Pick<SavedTarget, "value" | "per_day">,
  asked: TargetChange,
): string | null {
  const moves = saved.value !== asked.target && needsLimitsCheck(saved.value, asked.target);
  if (moves && asked.per_day === null)
    return "1 日に自動で始める数の上限を、1 以上の整数で入れてください";
  // 減らすのは待たせない
  const raises = (asked.per_day ?? 0) > (saved.per_day ?? 0);
  return (moves || raises) && !asked.limits_checked
    ? "支払い先の上限を確かめてから、選んでください"
    : null;
}

/** 書いた後に、前より多く自動で始まるか（たまっている Issue を、すぐに見直させる） */
export function startsMore(
  saved: Pick<SavedTarget, "per_day" | "auto_start">,
  asked: TargetChange,
): boolean {
  const perDay = asked.per_day ?? saved.per_day;
  if (!asksLimits(asked.target) || perDay === null) return false;
  return saved.auto_start !== "wide" || perDay > (saved.per_day ?? 0);
}
