import { lastWeek } from "../../dispatch/core/thread-review.ts";
import type { ReviewSide, ThreadReviewNotice } from "./thread-review-notice.ts";

const WEEK_MS = 7 * 24 * 60 * 60_000;

/** これより前の週は、もう選び足されない（選ぶのは、前の週の判定だけ） */
export const pickedUntil = (now: number): number => lastWeek(now).from;

/** 結論は判定から 7 日たって頼むので、ふつうは pickedUntil の頃に出そろう。止まった行があっても、もう 1 週で送る */
const overdue = (week: number, now: number): boolean => week <= pickedUntil(now) - 2 * WEEK_MS;

/** conclusion: 結論が出ていれば、その値・judgingMs: 対象にしてから判定するまで。記録が無ければ null */
export type ReviewedRow = {
  week: number;
  closed: boolean;
  outcome: "concluded" | "undecided" | "waiting";
  conclusion: string | null;
  judgingMs: number | null;
  pr: number | null;
  url: string | null;
};

function median(values: readonly number[]): number | null {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.slice(Math.ceil(sorted.length / 2) - 1, Math.floor(sorted.length / 2) + 1);
  return middle.length === 0 ? null : middle.reduce((sum, ms) => sum + ms, 0) / middle.length;
}

function sideOf(rows: readonly ReviewedRow[]): ReviewSide {
  const concluded = (value: string) =>
    rows.filter(({ outcome, conclusion }) => outcome === "concluded" && conclusion === value);
  const doubtful = concluded("doubtful");
  return {
    valid: concluded("valid").length,
    doubtful: doubtful.length,
    unknown: concluded("unknown").length,
    links: doubtful.flatMap(({ pr, url }) => (pr === null || url === null ? [] : [{ pr, url }])),
  };
}

function noticeOf(week: number, rows: readonly ReviewedRow[]): ThreadReviewNotice {
  const late = rows.filter(({ outcome }) => outcome === "waiting").length;
  return {
    kind: "thread-review",
    id: `thread-review:${week}`,
    from: week,
    until: week + WEEK_MS,
    closed: sideOf(rows.filter(({ closed }) => closed)),
    open: sideOf(rows.filter(({ closed }) => !closed)),
    undecided: late + rows.filter(({ outcome }) => outcome === "undecided").length,
    late,
    medianMs: median(rows.flatMap(({ judgingMs }) => judgingMs ?? [])),
  };
}

/** 結論の出そろった週の知らせ（古い週が先）。行の無い週の分は作らない */
export function weekNotices(rows: readonly ReviewedRow[], now: number): ThreadReviewNotice[] {
  const weeks = Map.groupBy(rows, ({ week }) => week);
  return [...weeks]
    .toSorted(([a], [b]) => a - b)
    .filter(
      ([week, own]) =>
        week < pickedUntil(now) &&
        (overdue(week, now) || own.every(({ outcome }) => outcome !== "waiting")),
    )
    .map(([week, own]) => noticeOf(week, own));
}
