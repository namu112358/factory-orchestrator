import { formatDuration, type rangeOf } from "./trace-summary.ts";
import type { Node } from "./trace-tree.ts";

/** 時刻の記録が 1 つも無ければ null */
export type Range = ReturnType<typeof rangeOf>;
/** 位置と幅は、軸の全体を 100 とした割合。width の null は、長さが分からない印 */
export type Mark = { x: number; width: number | null; words: string };

/** 短いスパンも見えるようにする幅。軸の右端で始まっても、棒が外に出ない */
const MIN_WIDTH = 0.8;

export function markOf({ start, end }: Pick<Node, "start" | "end">, range: Range): Mark | null {
  const at = start ?? end;
  if (range === null || at === null) return null;
  // 記録が 1 つの時刻だけなら、割る長さが無い
  const share = 100 / Math.max(range.to - range.from, 1);
  const x = (at - range.from) * share;
  const since = `始まりから ${formatDuration(at - range.from)}`;
  if (start === null) return { x, width: null, words: `${since}の所で終わり` };
  if (end === null) return { x, width: null, words: `${since}の所で始まり` };
  const width = Math.max((end - start) * share, MIN_WIDTH);
  return { x: Math.min(x, 100 - width), width, words: `${since}の所の棒` };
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
