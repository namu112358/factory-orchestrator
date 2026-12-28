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

/** 止まりのひと続き。pulls: 判定の無いまま残っている PR と、落ちた時刻・since: 最初に落ちた時刻 */
type Outage = {
  pulls: Map<number, number>;
  since: number;
  last: JudgeRun;
  stopped: boolean;
  recoveredAt: number | null;
};

function failed(outages: Outage[], run: JudgeRun): void {
  let outage = outages.at(-1);
  if (outage === undefined || outage.recoveredAt !== null || run.at - outage.last.at > QUIET_MS) {
    outage = { pulls: new Map(), since: run.at, last: run, stopped: false, recoveredAt: null };
    outages.push(outage);
  }
  outage.pulls.set(run.pr, run.at);
  outage.last = run;
  const recent = [...outage.pulls.values()].filter((at) => run.at - at <= STOPPED_WITHIN_MS);
  outage.stopped ||= recent.length >= STOPPED_PULLS;
}

/**
 * 落ちていた PR で通ったときだけ、直ったと読む。Claude に聞かずに決まる PR（依存の更新など）は、止まっている間も通るため、
 * ほかの PR の成功は、直った証拠にならない
 */
function passed(outages: Outage[], run: JudgeRun): void {
  for (const outage of outages) if (outage.pulls.delete(run.pr)) outage.recoveredAt ??= run.at;
}

function noticeOf(check: string, outage: Outage): JudgeNotice {
  const { since, last, recoveredAt } = outage;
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

/**
 * 今の姿から、出す知らせを決める。同じ姿なら ID も同じで、受け手が 2 通めを捨てる（止まっている間は、失敗のあった日に 1 通）。
 * 直った後の失敗が、まだ出していない直った知らせを消さないよう、ひと続きごとに出す
 */
export function judgeNotices(check: string, runs: readonly JudgeRun[], now: number): JudgeNotice[] {
  const outages: Outage[] = [];
  for (const run of runs) (run.ok ? passed : failed)(outages, run);
  return outages
    .filter((o) => o.stopped && now - (o.recoveredAt ?? o.last.at) <= NEWS_MS)
    .map((o) => noticeOf(check, o));
}
