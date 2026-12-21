import { MAX_FIXES, MAX_REASSESS } from "../../flow/core/rules.ts";
import type { Job, RunEnd } from "../../flow/core/types.ts";

type Run = { job: Job; pr: number | null; sha: string | null; end: RunEnd | null };

/** PR を作る回（実装と、作り直すと決めた見直し） */
export const makesPull = (r: { job: Job }): boolean =>
  r.job === "implement" || r.job === "reassess";

/** 見直しの回のうち、決めて終えたもの（続けて直した・作り直した）の数。Issue ごと（PR をまたぐ） */
const decided = (runs: readonly Run[]): number =>
  runs.filter((r) => r.job === "reassess" && (r.end === "fixed" || r.end === "pr-created")).length;

/**
 * チェックが落ちた PR に、次に頼むこと。null: この頭にもう頼んだ。limit: 直しも見直しも上限（人待ち fix-limit）。
 * 人が止めた直しは、頼んだことにも直しの回数にも数えない（人が解いたら、同じ頭でも直しを頼み直す）。
 * 見直しが blocked で止まった頭は、頼んだことに数えない（人が答えたら、同じ頭で見直しを続ける）
 */
export function fixNext(
  runs: readonly Run[],
  pr: number,
  head: string,
): "fix" | "reassess" | "limit" | null {
  const onPull = runs.filter((r) => r.pr === pr && r.end !== "stopped");
  const fixes = onPull.filter((r) => r.job === "fix");
  const asked = [...fixes, ...onPull.filter((r) => r.job === "reassess" && r.end !== "blocked")];
  if (asked.some((r) => r.sha === head)) return null;
  // 期限切れ・起動の失敗で出し直した直しは数えない（直しを終えた回だけを数える）
  const counted = fixes.filter((r) => r.end !== "expired" && r.end !== "fire-failed").length;
  if (counted < MAX_FIXES) return "fix";
  return decided(runs) < MAX_REASSESS ? "reassess" : "limit";
}
