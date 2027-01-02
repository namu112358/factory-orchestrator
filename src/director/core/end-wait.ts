import { END_DEF } from "../../flow/core/flow.ts";
import type { LabelFlags } from "../../flow/core/labels.ts";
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
 * 答え待ちでなく answer-loop。answer-loop は人が解かないと次の回が起きないので、MAX_BLOCKED の倍数ごとに数えれば、
 * 人が解いて続けさせた後の blocked は、また答え待ち（コメントで答えられる）から数え直す
 */
export function waitOfEnd(runs: readonly Ended[], end: RunEnd): WaitReason | undefined {
  const reason = WAIT_OF_END[end];
  if (reason !== "answer") return reason;
  const n = blockedTail(runs);
  return n > 0 && n % MAX_BLOCKED === 0 ? "answer-loop" : reason;
}

/**
 * この見直しで解いた人待ち（current）に、解いた時刻を入れた行。外の番の期限を解いた時刻から数えるため（解く前の行のままでは、
 * 期限切れと読んで、すぐ人待ちに戻す）
 */
export const releasedNow = <W extends { releasedAt: number | null }>(
  waits: readonly W[],
  current: W | null,
  now: number,
): W[] => waits.map((w) => (w === current ? { ...w, releasedAt: now } : w));

/** 台帳の人待ちの行（plan.ts の WaitRow） */
export type Release = {
  labelWrittenAt: number | null;
  releasedAt: number | null;
  labelClearedAt: number | null;
  answeredAt?: number | null;
};

/** 書き終えた理由のラベルを人が外した */
const labelRemoved = (row: Release, f: LabelFlags): boolean =>
  !f.answer && !f.help && row.labelWrittenAt !== null;
/** 人が解いた: 理由のラベルを外したか、答え待ちに答えた */
export const releasedByHuman = (row: Release, f: LabelFlags): boolean =>
  labelRemoved(row, f) || (row.answeredAt ?? null) !== null;

/**
 * 人が解いた行か。人が解くのは、書き終えた理由のラベルを外したときなので、解いた時刻と外し終えた時刻が同じになる（plan.ts の
 * unwait の labelCleared）。自動で解いた行は、オーケストレーターが後からラベルを外す
 */
const freedByHuman = (w: Release): boolean =>
  (w.answeredAt ?? null) !== null ||
  (w.labelWrittenAt !== null && w.labelClearedAt === w.releasedAt);

/**
 * 人に知らせたと数える行か（解いていないか、人が解いた）。自動で解けた行は数えない: 原因が同じ頭で戻ったとき、数えると、
 * だれにも知らされずに止まる
 */
export const countsAsTold = (w: Release): boolean => w.releasedAt === null || freedByHuman(w);

/**
 * この原因の人待ちを、もう出し直さないか。current: この見直しで解いた人待ち。回の終わり方から来た行（run を持つ）は、終わり方が
 * 後から変わらないので、自動で解けた後も数える
 */
export function settledCause<W extends Cause>(
  waits: readonly W[],
  row: Pick<Cause, "reason" | "run" | "sha">,
  current: W | null,
): boolean {
  return waits
    .filter((w) => w.unfinished !== true && (w.releasedAt !== null || w === current))
    .filter((w) => w.reason === row.reason && w.run === row.run && w.sha === row.sha)
    .some((w) => w.run !== null || countsAsTold(w));
}

type Cause = Release & {
  reason: WaitReason;
  run: number | null;
  sha: string | null;
  unfinished?: boolean;
};

/** 続けて期限切れになった回の数（起こし直しは数えない） */
export function expiredTail(runs: readonly Ended[]): number {
  let n = 0;
  for (const run of runs.toReversed()) {
    if (run.job === "rereview") continue;
    if (run.end !== "expired") break;
    n++;
  }
  return n;
}
