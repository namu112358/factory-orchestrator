import { AI_DEADLINE_MS, MAX_FIRE_WAIT_MS, START_DEADLINE_MS } from "../../flow/core/rules.ts";
import type { RunEnd } from "../../flow/core/types.ts";

type Run = {
  run: number;
  job: string;
  requestedAt: number;
  firedAt: number | null;
  claimedAt: number | null;
  aliveAt: number | null;
  end: RunEnd | null;
  endedAt: number | null;
};

type Expire = {
  type: "end-run";
  issue: number;
  run: number;
  end: "expired" | "fire-failed";
  at: number;
};
type Stop =
  | { type: "end-run"; issue: number; run: number; end: "stopped"; at: number }
  | { type: "stop-run"; issue: number; run: number };

/**
 * runs: 期限が切れていれば、最後の回を、終えた写しに替えたもの。active: 進行中の回。nextAt: その期限。actions: 期限切れで足す書き込み。
 * stopping: 人が止めたときにだけ足す書き込み（動いている回を降ろす）
 */
type Live<R> = {
  runs: readonly R[];
  active: R | null;
  nextAt: number | null;
  actions: Expire[];
  stopping: Stop[];
};

function runDeadline(run: Run): { at: number; end: Expire["end"] } {
  if (run.firedAt === null) return { at: run.requestedAt + MAX_FIRE_WAIT_MS, end: "fire-failed" };
  if (run.claimedAt === null) return { at: run.firedAt + START_DEADLINE_MS, end: "expired" };
  return {
    at: Math.max(run.claimedAt, run.aliveAt ?? run.claimedAt) + AI_DEADLINE_MS,
    end: "expired",
  };
}

/** 最後の回の期限（過ぎた期限も返す）。もう終わったか、回が無ければ null */
export function runDeadlineOf(runs: readonly Run[]): number | null {
  const last = runs.at(-1);
  return last?.end === null ? runDeadline(last).at : null;
}

/** 最後の回が、終わらず、期限も過ぎていないか（終わりを知らせずに落ちた rereview の行は開いたまま残るので、期限も見る） */
export const runningAt = (runs: readonly Run[], now: number): boolean =>
  now < (runDeadlineOf(runs) ?? Number.NEGATIVE_INFINITY);

/**
 * 最後の回が動いているか・期限が切れたか・人が止めたら降ろすか。runs は古い順で、handover が引き取った後のもの。
 * PR が開いた実装の回は、PR の事実に任せるので進行中と数えず、期限も見ないが、/done の前なら人が止めたときに降ろす
 */
export function liveRun<R extends Run>(o: {
  issue: number;
  runs: readonly R[];
  pullOpen: boolean;
  now: number;
}): Live<R> {
  const { issue, runs, now } = o;
  const idle: Live<R> = { runs, active: null, nextAt: null, actions: [], stopping: [] };
  const last = runs.at(-1);
  if (last?.end !== null || last.job === "rereview") return idle;
  const { run } = last;
  const stopping: Stop[] = [
    { type: "end-run", issue, run, end: "stopped", at: now },
    { type: "stop-run", issue, run },
  ];
  if (last.job === "implement" && o.pullOpen) return { ...idle, stopping };
  const { at, end } = runDeadline(last);
  if (now < at) return { ...idle, active: last, nextAt: at, stopping };
  return {
    ...idle,
    runs: [...runs.slice(0, -1), { ...last, end, endedAt: at }],
    actions: [{ type: "end-run", issue, run, end, at }],
  };
}
