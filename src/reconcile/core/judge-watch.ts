import { jstDay } from "../../flow/core/jst-day.ts";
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

/**
 * 今の止まり。from: 続けて落ち始めた時刻（間が空いたら新しくなる）・stopped: from からの失敗で止まったと読んだか・
 * since: まだ直ったと言えていない止まりの、最初に落ちた時刻（止まったと読んだことが無ければ null）
 */
type Outage = { from: number; stopped: boolean; since: number | null; last: JudgeRun };
type Recovery = { since: number; at: number; last: JudgeRun };

/** missing: 判定の無いまま残っている PR と、最後に落ちた時刻 */
type State = { missing: Map<number, number>; outage: Outage | null; recoveries: Recovery[] };

function failed(state: State, run: JudgeRun): void {
  const { missing, outage } = state;
  missing.set(run.pr, run.at);
  const same = outage !== null && run.at - outage.last.at <= QUIET_MS;
  const from = same ? outage.from : run.at;
  const start = Math.max(from, run.at - STOPPED_WITHIN_MS);
  const stopped =
    (same && outage.stopped) ||
    [...missing.values()].filter((at) => at >= start).length >= STOPPED_PULLS;
  const since = outage?.since ?? (stopped ? from : null);
  state.outage = { from, stopped, since, last: run };
}

/**
 * 落ちていた PR で通ったときだけ、直ったと読む。Claude に聞かずに決まる PR（依存の更新など）は、止まっている間も通るため、
 * ほかの PR の成功は、直った証拠にならない
 */
function passed(state: State, run: JudgeRun): void {
  const { outage } = state;
  if (!state.missing.delete(run.pr) || outage === null) return;
  if (outage.since !== null)
    state.recoveries.push({ since: outage.since, at: run.at, last: outage.last });
  state.outage = null;
}

/**
 * 今の姿から、出す知らせを決める。同じ姿なら ID も同じで、受け手が 2 通めを捨てる（止まっている間は、失敗のあった日に 1 通）。
 * 直った後の失敗が、まだ出していない直った知らせを消さないよう、直った分と今の止まりを並べて返す
 */
export function judgeNotices(check: string, runs: readonly JudgeRun[], now: number): JudgeNotice[] {
  const state: State = { missing: new Map(), outage: null, recoveries: [] };
  for (const run of runs) (run.ok ? passed : failed)(state, run);

  const isNews = (at: number) => now - at <= NEWS_MS;
  const pullsIn = (from: number, to: number) =>
    [...state.missing]
      .filter(([, at]) => at >= from && at <= to)
      .map(([pr]) => pr)
      .sort((a, b) => a - b);
  const notices = state.recoveries
    .filter(({ at }) => isNews(at))
    .map(({ since, at, last }): JudgeNotice => ({
      kind: "judge",
      id: `judge:${check}:recovered:${at}`,
      check,
      since,
      recoveredAt: at,
      pulls: pullsIn(since, at),
      lastRun: last.id,
    }));
  const { outage } = state;
  if (outage?.stopped && isNews(outage.last.at)) {
    const { from, last } = outage;
    const day = jstDay(last.at);
    notices.push({
      kind: "judge",
      // 遅れて届いた失敗で from が早まっても ID が変わらないよう、時刻でなく、その日の何度めの止まりかで決める
      id: `judge:${check}:stopped:${day}:${state.recoveries.filter((r) => jstDay(r.at) === day).length}`,
      check,
      since: from,
      recoveredAt: null,
      pulls: pullsIn(from, last.at),
      lastRun: last.id,
    });
  }
  return notices;
}
