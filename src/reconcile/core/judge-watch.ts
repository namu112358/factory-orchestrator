import { jstDay, jstDayStart } from "../../flow/core/jst-day.ts";
import type { JudgeNotice } from "../../slack/core/judge-notice.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** 止まっている間の PR をさかのぼって数える長さ */
export const LOOKBACK_MS = 30 * DAY_MS;

/** 1 つの PR だけの失敗（差分が大きすぎるなど）と、止まったのを見分ける */
const STOPPED_PULLS = 2;
const STOPPED_WITHIN_MS = DAY_MS;

/** 落ちた PR が流し直されないまま直ることもあるので、これだけ間の空いた失敗は、別の止まりとして数え始める */
const QUIET_MS = 3 * DAY_MS;

/** 前からの記録を初めて読んだときに、終わった話を知らせない */
const NEWS_MS = DAY_MS;

/** 判定のジョブが、判定できて終わったか（ok）・できずに落ちたか。時刻の順に渡す */
export type JudgeRun = { id: number; pr: number; ok: boolean; at: number };

/** pulls: 判定の無いまま残っている PR・since: 最初に落ちた時刻 */
type Outage = {
  pulls: Map<number, number>;
  since: number;
  last: JudgeRun;
  stopped: boolean;
  recoveredAt: number | null;
};

function failed(now: Outage | null, run: JudgeRun): Outage {
  const outage: Outage =
    now === null || now.recoveredAt !== null || run.at - now.last.at > QUIET_MS
      ? { pulls: new Map(), since: run.at, last: run, stopped: false, recoveredAt: null }
      : now;
  const pulls = new Map(outage.pulls).set(run.pr, run.at);
  const recent = [...pulls.values()].filter((at) => run.at - at <= STOPPED_WITHIN_MS);
  const stopped = outage.stopped || recent.length >= STOPPED_PULLS;
  return { ...outage, pulls, last: run, stopped };
}

/**
 * 落ちていた PR で通ったときだけ、直ったと読む。Claude に聞かずに決まる PR（依存の更新など）は、止まっている間も通るため、
 * ほかの PR の成功は、直った証拠にならない
 */
function passed(now: Outage | null, run: JudgeRun): Outage | null {
  if (now === null || !now.pulls.has(run.pr)) return now;
  const pulls = new Map(now.pulls);
  pulls.delete(run.pr);
  return { ...now, pulls, recoveredAt: now.recoveredAt ?? run.at };
}

/** 今の姿から、出す知らせを決める。同じ姿なら ID も同じで、受け手が 2 通めを捨てる（止まっている間は、失敗のあった日に 1 通） */
export function judgeNotice(
  check: string,
  runs: readonly JudgeRun[],
  now: number,
): JudgeNotice | null {
  let outage: Outage | null = null;
  for (const run of runs) outage = run.ok ? passed(outage, run) : failed(outage, run);
  if (outage === null || !outage.stopped) return null;

  const { since, last, recoveredAt } = outage;
  if (now - (recoveredAt ?? last.at) > NEWS_MS) return null;
  const state =
    recoveredAt === null
      ? `stopped:${Math.max(since, jstDayStart(jstDay(last.at)))}`
      : `recovered:${recoveredAt}`;
  return {
    kind: "judge",
    id: `judge:${check}:${state}`,
    check,
    since,
    recoveredAt,
    pulls: [...outage.pulls.keys()].sort((a, b) => a - b),
    lastRun: last.id,
  };
}
