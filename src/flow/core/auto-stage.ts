/** 全リポジトリに共通の設定「自動で進める範囲」の段階。標準（standard）は、危険度と手間が自動の範囲のものだけを、人に聞かずに進める */
export type AutoStage = "standard" | "wide";

/** 設定の行から読む。行が無い・知らない段階・1 日の上限の無い wide は、狭い側の standard にする */
export function autoStageOf(row: { stage: unknown; per_day: unknown } | null): AutoStage {
  const capped = Number.isSafeInteger(row?.per_day) && Number(row?.per_day) >= 1;
  return row?.stage === "wide" && capped ? "wide" : "standard";
}
