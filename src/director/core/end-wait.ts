import { END_DEF } from "../../flow/core/flow.ts";
import { MAX_BLOCKED } from "../../flow/core/rules.ts";
import type { Job, RunEnd, WaitReason } from "../../flow/core/types.ts";

const WAIT_OF_END: Partial<Record<RunEnd, WaitReason>> = Object.fromEntries(
  Object.values(END_DEF).flatMap((e) => (e.wait === null ? [] : [[e.id, e.wait]])),
);

type Ended = { job: Job; end: RunEnd | null };

/** 最後の回と同じ仕事で、続けて blocked で終えた回の数（間にほかの終わり方・ほかの仕事の回があれば、そこで数え直す） */
function blockedTail(runs: readonly Ended[]): number {
  const job = runs.at(-1)?.job;
  let n = 0;
  for (const run of runs.toReversed()) {
    if (run.job !== job || run.end !== "blocked") break;
    n++;
  }
  return n;
}

/**
 * 最後の回の終わり方（end）が求める人待ち。runs は古い順の回で、最後が終えた回。同じ仕事の blocked が MAX_BLOCKED 回続いたら、
 * 答え待ちでなく answer-loop
 */
export function waitOfEnd(runs: readonly Ended[], end: RunEnd): WaitReason | undefined {
  const reason = WAIT_OF_END[end];
  return reason === "answer" && blockedTail(runs) >= MAX_BLOCKED ? "answer-loop" : reason;
}
