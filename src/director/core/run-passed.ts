import type { RunEnd } from "../../flow/core/types.ts";
import type { ObservedPull } from "../../github/core/observe.ts";
import { failingOf, green } from "./pull-state.ts";

type Run = { run: number; job: string; end: RunEnd | null; passedSince?: boolean };

/** 頼んだ後に PR が通った回 */
export type RunPassed = { type: "run-passed"; issue: number; run: number };

/**
 * 衝突の計算中は、まだ通ったと読まない。列に入っていて読まないチェックが残るだけなら、通ったと読む（期限切れの直しを出し直すと、
 * その push で列から外れる）
 */
const passes = (pull: ObservedPull | null): boolean =>
  green(pull) && pull?.conflictPending !== true;

/**
 * 頼んだ後に PR が通ったことを、回に残す。今の姿だけで見分けると、通った後の push や検査の流れ直しで、何も落ちていない PR に、
 * 期限切れの回を出し直す
 */
export function markPassed<R extends Run>(o: {
  issue: number;
  runs: readonly R[];
  active: R | null;
  pull: ObservedPull | null;
}): { runs: readonly R[]; actions: RunPassed[] } {
  const { issue, runs, active } = o;
  const last = passes(o.pull) ? runs.findLast((r) => r.job !== "rereview") : undefined;
  const unfinished = last === active || last?.end === "expired";
  if (last === undefined || !unfinished) return { runs, actions: [] };
  if (last.passedSince === true) return { runs, actions: [] };
  return {
    runs: runs.map((r) => (r === last ? { ...r, passedSince: true } : r)),
    actions: [{ type: "run-passed", issue, run: last.run }],
  };
}

/** 頼んだ後に一度通った、開いている PR か */
export const reached = (
  pull: ObservedPull | null,
  last: Pick<Run, "passedSince">,
): pull is ObservedPull => last.passedSince === true && pull?.state === "open";

/** 期限切れの回の続きが要らない PR か: マージされたか、一度通った後に何も落ちていない */
export const settledPull = (pull: ObservedPull | null, last: Pick<Run, "passedSince">): boolean =>
  pull?.state === "merged" || (reached(pull, last) && failingOf(pull) === null);
