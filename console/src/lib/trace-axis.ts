import { formatDuration } from "./trace-summary.ts";
import type { Node } from "./trace-tree.ts";

export type Period = { from: number; to: number };
/** 表示する区間。origin は、拡大しても変わらない、はじめの記録の時刻。時刻の記録が 1 つも無ければ null */
export type Range = (Period & { origin: number }) | null;
/** 位置と幅は、表示する区間を 100 とした割合。width の null は、長さが分からない印 */
export type Mark = { x: number; width: number | null; words: string };

/** 短いスパンも見えるようにする幅 */
const MIN_WIDTH = 0.8;

/** 区間の外のものは null。またぐものは、区間の端で切る */
export function markOf({ start, end }: Pick<Node, "start" | "end">, range: Range): Mark | null {
  const at = start ?? end;
  if (range === null || at === null) return null;
  if (at > range.to || (end ?? at) < range.from) return null;
  // 記録が 1 つの時刻だけなら、割る長さが無い
  const share = 100 / Math.max(range.to - range.from, 1);
  const x = (at - range.from) * share;
  const since = `始まりから ${formatDuration(at - range.origin)}`;
  if (start === null || end === null) {
    return { x, width: null, words: `${since}の所で${start === null ? "終わり" : "始まり"}` };
  }
  const left = Math.max(x, 0);
  const width = Math.max(Math.min((end - range.from) * share, 100) - left, MIN_WIDTH);
  return { x: Math.min(left, 100 - width), width, words: `${since}の所の棒` };
}

const MINUTE = 60_000;
const HOUR = 60;
const DAY = 24 * HOUR;
/** 目盛りの間隔（分）。時計で切りのよいもの */
const STEPS = [
  1,
  2,
  5,
  10,
  15,
  30,
  HOUR,
  2 * HOUR,
  3 * HOUR,
  6 * HOUR,
  12 * HOUR,
  DAY,
  2 * DAY,
  7 * DAY,
  14 * DAY,
  30 * DAY,
  90 * DAY,
];
/** 幅 380px でも、目盛りの文字が重ならない数 */
const MAX_GAPS = 4;

/** 日付の変わり目だけ、時刻の代わりに日付を出す */
function tickWords(at: Date): string {
  if (at.getHours() === 0 && at.getMinutes() === 0) return `${at.getMonth() + 1}/${at.getDate()}`;
  return `${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`;
}

export function ticksOf(range: Range): { x: number; words: string }[] {
  if (range === null) return [];
  const length = range.to - range.from;
  const step = STEPS.find((minutes) => minutes * MINUTE * MAX_GAPS >= length) ?? 365 * DAY;
  // 端末の時刻で切りのよい所に置くため、はじめの日の 0 時から数える
  const midnight = new Date(range.from).setHours(0, 0, 0, 0);
  const first = Math.ceil((range.from - midnight) / (step * MINUTE));
  const count = Math.floor((range.to - midnight) / (step * MINUTE)) - first + 1;
  return Array.from({ length: Math.max(count, 0) }, (_, i) => {
    const at = midnight + (first + i) * step * MINUTE;
    return { x: ((at - range.from) * 100) / Math.max(length, 1), words: tickWords(new Date(at)) };
  });
}

/** 目盛りが 1 分より細かくならないので、これより狭い区間は見せない */
const MIN_LENGTH = MINUTE;

/** 狭すぎれば広げ、全体の外に出る分は中へずらす。全体と同じか広くなれば null */
export function fitTo(whole: Period, { from, to }: Period): Period | null {
  const length = Math.round(Math.max(to - from, MIN_LENGTH));
  if (length >= whole.to - whole.from) return null;
  const start = Math.round((from + to - length) / 2);
  const fitted = Math.min(Math.max(start, whole.from), whole.to - length);
  return { from: fitted, to: fitted + length };
}

/** 全体の中の 2 つの位置（0 から 1。順は問わない）の間 */
export function periodOf(whole: Period, a: number, b: number): Period {
  const at = (share: number) => whole.from + share * (whole.to - whole.from);
  return { from: at(Math.min(a, b)), to: at(Math.max(a, b)) };
}
