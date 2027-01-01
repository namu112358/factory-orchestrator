/**
 * next:human の付いた、AI の回が作った PR（Issue のブランチの PR）。会話で進めた PR と同じに「自動で触らない」とし、plan が導いたものから、
 * 新しい起動と、自動で決めた人待ちを除く。human-driven にしないのは、Issue の next:human と違って動いている回を降ろさず、
 * state:working と、AI が進めている扱い（plan-ledger.ts の heldByAi）を残すため。Ready と頭の commit の替えは、attended.ts の
 * readies と requeue.ts が止める
 */
import type { Job, Phase, WaitReason } from "../../flow/core/types.ts";
import type { ObservedPull } from "../../github/core/observe.ts";
import { runningAt } from "./live-run.ts";
import { implementedYet } from "./next-work.ts";
import { heldOpen } from "./pull-state.ts";

type Action = { type: string; reason?: WaitReason; labelWritten?: boolean };

type Step = {
  phase: Phase;
  wait: WaitReason | null;
  job: Job | null;
  reissue: Job | null;
  nextAt: number | null;
  ledger: readonly Action[];
};

type Runs = readonly (Parameters<typeof runningAt>[0][number] & { job: Job })[];
type Rows = { runs: Runs; closedAt: number | null };

/** 回が自分で伝えた終わり方（問い・失敗・宛先違い）の人待ち。止めていても、人が読まないと分からないので出す */
const TOLD_BY_RUN: ReadonlySet<WaitReason | undefined> = new Set<WaitReason>([
  "answer",
  "answer-loop",
  "routine-failed",
  "fire-mismatch",
]);

/** 期限・検査・列から自動で決めた、この見直しの人待ち。理由のラベルがもう付いているもの（人が付けた札）は含めない */
const automatic = (a: Action): boolean =>
  a.type === "wait" && a.labelWritten !== true && !TOLD_BY_RUN.has(a.reason);

const PULL_PHASES: ReadonlySet<Phase> = new Set(["review-wait", "approve-wait", "fix-wait"]);

/** この見直しで終える回（期限切れ・引き取り）は、台帳の行がまだ開いていても数えない */
const running = (ledger: readonly Action[], runs: Runs, now: number): boolean =>
  runningAt(runs, now) && !ledger.some((a) => a.type === "end-run");

/** 今の PR に向けた、この見直しの起動か自動の人待ちがある */
const asking = (d: Step): boolean =>
  d.job !== null || d.reissue !== null || d.ledger.some(automatic);

/** 前からある人待ち・回が伝えた人待ち・動いている回は、そのままにする */
const untouched = (d: Step): boolean =>
  !asking(d) && (d.wait !== null || !PULL_PHASES.has(d.phase));

const stops = (d: Step, pull: ObservedPull | null, rows: Rows): boolean =>
  heldOpen(pull) && implementedYet(rows) && !untouched(d);

/** 除いた人待ちと起動は、印が外れた後の見直しが、今の姿と台帳から決め直す */
export function heldStep<D extends Step>(
  d: D,
  pull: ObservedPull | null,
  rows: Rows,
  now: number,
): D & { parked: boolean } {
  if (!stops(d, pull, rows)) return { ...d, parked: false };
  return {
    ...d,
    phase: PULL_PHASES.has(d.phase) ? d.phase : "review-wait",
    wait: null,
    job: null,
    reissue: null,
    nextAt: asking(d) ? null : d.nextAt,
    ledger: d.ledger.filter((a) => !automatic(a)),
    parked: !running(d.ledger, rows.runs, now),
  };
}
