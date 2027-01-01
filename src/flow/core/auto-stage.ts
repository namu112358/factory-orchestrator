import type { ReviewScope } from "./change-class.ts";
import type { AutoLine } from "./flow.ts";

/** 計画・分割・実装を、人に聞かずにどこまで始めるか。標準（standard）は、危険度と手間が自動の範囲のものだけ */
export type AutoStage = "standard" | "wide";

/** 1 日に自動で始める数の上限（AUTO_START_PER_DAY）。1 以上の整数でなければ null（上限が無い） */
export function startsPerDayOf(value: unknown): number | null {
  const valid = typeof value === "string" && /^[1-9]\d*$/u.test(value);
  return valid && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

/**
 * 「レビューする対象」の段と、1 日に自動で始める数の上限（AUTO_START_PER_DAY）から決める。段だけを選んだリポジトリで、使う量の
 * 歯止めの無いまま広げないため、上限が 1 以上の整数でなければ standard にする
 */
export function autoStageOf(scope: ReviewScope | undefined, perDay: unknown): AutoStage {
  const capped = startsPerDayOf(perDay) !== null;
  return capped && (scope === "high-risk" || scope === "irreversible") ? "wide" : "standard";
}

/** 自動で進める危険度と手間の上限（flow.json の scope の線）。書いた人を信頼できない Issue は、段階によらず標準の上限にする */
export const autoLineOf = (stage: AutoStage, trusted: boolean): AutoLine =>
  stage === "wide" && trusted ? "wide" : "auto";

/** 合図の無い Issue も拾うか。広い段階では、リポジトリの PLAN_AUTO_REFINE によらず拾う */
export const autoRefines = (stage: AutoStage, setting: string | undefined): boolean =>
  stage === "wide" || setting === "true";
