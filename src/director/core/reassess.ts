import { MAX_FIXES, MAX_REASSESS } from "../../flow/core/rules.ts";
import type { Job, RunEnd } from "../../flow/core/types.ts";

type Run = { job: Job; pr: number | null; sha: string | null; end: RunEnd | null };

/** PR を作る回（実装と、作り直すと決めた見直し） */
export const makesPull = (r: { job: Job }): boolean =>
  r.job === "implement" || r.job === "reassess";

/** 頼まなかったのと同じに扱う終わり方（宛先違いは、着手していないことが確かなので、口を直したら同じ頭でも頼み直す） */
const NOT_ASKED: ReadonlySet<RunEnd | null> = new Set(["stopped", "fire-mismatch"]);

/** 見直しの回のうち、決めて終えたもの（続けて直した・作り直した）の数。Issue ごと（PR をまたぐ） */
const decided = (runs: readonly Run[]): number =>
  runs.filter((r) => r.job === "reassess" && (r.end === "fixed" || r.end === "pr-created")).length;

/**
 * チェックが落ちた（failing）PR に、次に頼む仕事。null: 落ちていない・この頭にもう頼んだ。limit: 直しも見直しも上限で、
 * 人待ち fix-limit にする（人が同じ頭で解いた後は、job の直しを頼む）。
 * 人が止めた直しと、宛先違いで断られた直しは、頼んだことにも直しの回数にも数えない（人が解いたら、同じ頭でも直しを頼み直す）。
 * 見直しが blocked で止まった頭は、頼んだことに数えない（人が答えたら、同じ頭で見直しを続ける）。
 * attended（会話で進めた PR）は作り直しを頼まず、直しの上限で人待ちにする。blocked で止まった直しは、人が答えたら同じ頭で続ける
 */
export function fixNext(
  runs: readonly Run[],
  failing: boolean,
  pull: { number: number; headSha: string; attended?: unknown },
): { job: "fix" | "reassess"; limit: boolean } | null {
  if (!failing) return null;
  const { number: pr, headSha: head } = pull;
  const attended = pull.attended !== undefined;
  const onPull = runs.filter((r) => r.pr === pr && !NOT_ASKED.has(r.end));
  const fixes = onPull.filter((r) => r.job === "fix");
  const asked = [
    ...fixes.filter((r) => !attended || r.end !== "blocked"),
    ...onPull.filter((r) => r.job === "reassess" && r.end !== "blocked"),
  ];
  if (asked.some((r) => r.sha === head)) return null;
  // 期限切れ・起動の失敗で出し直した直しは数えない（直しを終えた回だけを数える）
  const counted = fixes.filter((r) => r.end !== "expired" && r.end !== "fire-failed").length;
  const fixable = counted < MAX_FIXES;
  const limit = !fixable && (attended || decided(runs) >= MAX_REASSESS);
  return { job: fixable || limit ? "fix" : "reassess", limit };
}
