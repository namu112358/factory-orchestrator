/** 記録が D1 に写るまでの遅れで、決めた 400 回を超えないための余り（Issue #2197） */
const MAX_SELF_REVIEWS = 380;
/** レビュー役の差し戻しが、側ごとにこの数の組だけたまれば、比べるのに足りる（Issue #2179） */
const ENOUGH_STOPS = 30;

/** first: PR の最初の 1 回・again: 合格した後の見せ直し。true なら自己レビューをする */
type SelfReviewAnswer = { first: boolean; again: boolean };

export type ReviewRow = {
  pr: number;
  clone: string;
  name: "prereview" | "self-review";
  verdict: "pass" | "stop";
  head: string;
  at: number;
  /** 同じ記録が載っている PR の数（同じブランチで PR を作り直すと 2 つになる） */
  copies: number;
};

/** 読めない値は 0（しない） */
export const selfReviewLimit = (value: string | undefined): number =>
  value !== undefined && /^\d+$/u.test(value) ? Math.min(Number(value), MAX_SELF_REVIEWS) : 0;

const commitOf = ({ pr, clone, head }: ReviewRow): string => JSON.stringify([pr, clone, head]);

/** commit ごとの、いちばん古い行 */
const oldestByCommit = (rows: readonly ReviewRow[]): Map<string, ReviewRow> =>
  new Map(rows.toReversed().map((row) => [commitOf(row), row]));

/** 差し戻しの後の見せ直しは、どちらの側にも数えない */
function sideAfter(before: ReviewRow["verdict"] | undefined): keyof SelfReviewAnswer | null {
  if (before === undefined) return "first";
  return before === "pass" ? "again" : null;
}

/** 組と側の決め方は queries/self-review-pairs.sql と同じ（変えるときは両方を直す）。rows は古い順 */
function countStops(rows: readonly ReviewRow[]): Record<keyof SelfReviewAnswer, number> {
  const reviews = rows.filter((row) => row.name === "prereview");
  const selfReviews = oldestByCommit(rows.filter((row) => row.name === "self-review"));
  const isAfterSelfReview = (review: ReviewRow): boolean =>
    (selfReviews.get(commitOf(review))?.at ?? Infinity) < review.at;
  const pairedStops = new Set(
    [...oldestByCommit(reviews).values()]
      .filter((review) => review.verdict === "stop")
      .filter(isAfterSelfReview),
  );
  const stops = { first: 0, again: 0 };
  const lastVerdict = new Map<number, ReviewRow["verdict"]>();
  for (const review of reviews) {
    const side = sideAfter(lastVerdict.get(review.pr));
    if (side !== null && pairedStops.has(review)) stops[side] += 1;
    lastVerdict.set(review.pr, review.verdict);
  }
  return stops;
}

/** 上限は費用のためなので、組にならなかった回も、PR の作り直しで重なった行も数える（多く数えるほうが早く止まる） */
export function selfReviewAnswer(limit: number, rows: readonly ReviewRow[]): SelfReviewAnswer {
  const done = rows.reduce((n, row) => n + (row.name === "self-review" ? row.copies : 0), 0);
  if (done >= limit) return { first: false, again: false };
  const stops = countStops(rows);
  return { first: stops.first < ENOUGH_STOPS, again: stops.again < ENOUGH_STOPS };
}
