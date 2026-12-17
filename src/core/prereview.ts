/**
 * push の前のレビューの結果。実装と直しの Routine が、`/done` の本文の任意の項目 `prereview` で知らせる。
 * 指摘の本文は受けない（数だけ）。
 * - rounds: レビュー役に見せた回数（飛ばしたときは 0）
 * - result: skipped はレビュー役を呼べず飛ばした・gave-up は 3 回続けて差し戻され、push せずに止めた
 * - blocking: 差し戻しで受けた止める指摘の件数の合計
 *
 * 形の合わない項目は捨てる（`/done` そのものは受ける。記録のために仕事の終わりを落とさない）。
 */
export type PreReview = {
  rounds?: number;
  rejections?: number;
  result?: PreReviewResult;
  blocking?: number;
};

export type PreReviewResult = "passed" | "skipped" | "gave-up";

export const PRE_REVIEW_RESULTS: readonly PreReviewResult[] = ["passed", "skipped", "gave-up"];

/** 回数の上限（これより大きい値は、形が合わないとして捨てる）。手順では 3 回で止めるので、十分に大きく取る */
export const MAX_PRE_REVIEW_ROUNDS = 100;
/** 止める指摘の件数の合計の上限（同じ） */
export const MAX_PRE_REVIEW_BLOCKING = 10_000;

const count = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;

/** 項目の間の食い違い（差し戻しが回数より多いなど）は確かめない（届いたとおりに残し、読む側で見る） */
export function parsePreReview(input: unknown): PreReview | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const r = input as Record<string, unknown>;
  const out: PreReview = {};
  if (count(r.rounds, MAX_PRE_REVIEW_ROUNDS)) out.rounds = r.rounds;
  if (count(r.rejections, MAX_PRE_REVIEW_ROUNDS)) out.rejections = r.rejections;
  if (typeof r.result === "string" && (PRE_REVIEW_RESULTS as readonly string[]).includes(r.result))
    out.result = r.result as PreReviewResult;
  if (count(r.blocking, MAX_PRE_REVIEW_BLOCKING)) out.blocking = r.blocking;
  return Object.keys(out).length > 0 ? out : undefined;
}
