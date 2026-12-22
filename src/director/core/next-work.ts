import type { LabelFlags } from "../../flow/core/labels.ts";
import { autoRefinable, excluded } from "../../flow/core/triage.ts";
import type { Job, Phase, RunEnd } from "../../flow/core/types.ts";

export type NextWork = { phase: Phase; job?: Job; auto?: boolean };

/**
 * plan の 8 段め（次の仕事）のうち、合図と最後の回から決まるもの。自動で拾う（flow/core/triage.ts）のは、このまとまりで係が
 * まだ一度も回を起こしておらず、PR も無い Issue だけ（fresh。係の後で人が合図を外したもの・マージの後も開いたままの Issue を
 * 拾い直さない）。null なら、呼んだ側が足りないものの人待ちを決める
 */
export function nextWork(
  f: LabelFlags,
  last: { job: Job; end: RunEnd | null } | null,
  fresh: boolean,
  labels: readonly string[],
): NextWork | null {
  if (f.refine) return { phase: "refine-wait", job: "refine" };
  if (f.implement) return { phase: "implement-wait", job: "implement" };
  if (last?.end === "refined-interactive") return { phase: "human-driven" };
  if (last?.job === "refine" && last.end !== "refined")
    return { phase: "refine-wait", job: "refine" };
  if (fresh && autoRefinable(labels)) return { phase: "refine-wait", job: "refine", auto: true };
  return null;
}

/**
 * 前提の Issue（GitHub の Issue の依存の blocked by）が開いている間は、新しく着手しない（リファインメント・実装）。直し・
 * 起こし直し・期限切れの出し直しは止めない（着手した後で前提が足されても、途中で止めない）。答えは止めた前提の数（止めなければ 0）
 */
export const blockedStart = (job: Job | null, blockedBy = 0): number =>
  job === "refine" || job === "implement" ? blockedBy : 0;

/**
 * 実装しない種類（flow.json の triage の exclude）は、人や回が合図を付けても新しく着手しない（Epic まるごとを 1 本の PR に
 * しない）。直し・起こし直しは止めない（blockedStart と同じ）
 */
export const excludedStart = (job: Job | null, labels: readonly string[]): boolean =>
  (job === "refine" || job === "implement") && excluded(labels);
