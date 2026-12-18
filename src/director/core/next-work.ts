import type { LabelFlags } from "../../flow/core/labels.ts";
import { autoRefinable } from "../../flow/core/triage.ts";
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
  if (f.ready && f.auto) return { phase: "implement-wait", job: "implement" };
  if (last?.end === "refined-interactive") return { phase: "human-driven" };
  if (last?.job === "refine" && last.end !== "refined")
    return { phase: "refine-wait", job: "refine" };
  if (fresh && autoRefinable(labels)) return { phase: "refine-wait", job: "refine", auto: true };
  return null;
}
