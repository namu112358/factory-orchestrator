/**
 * push の前のレビュー（Issue #68）の結果。実装と直しの Routine が、`/done` の本文の任意の項目 `prereview` で知らせる。
 * 指摘の本文は受けない（数だけ）。
 * - rounds: レビュー役に見せた回数（飛ばしたときは 0）
 * - rejections: 差し戻された回数
 * - result: 最後の結果。passed: 合格して push した・skipped: レビュー役を呼べず飛ばした・gave-up: 3 回続けて差し戻され、push せずに止めた
 * - blocking: 差し戻しで受けた止める指摘の件数の合計
 *
 * どの項目も任意。形の合わない項目は捨てる（`/done` そのものは受ける。記録のために仕事の終わりを落とさない）。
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

/**
 * `/done` の本文の `prereview` を読む。形の合う項目だけを返す。合う項目が 1 つも無い（項目が無い・オブジェクトでない）ときは undefined。
 * 項目の間の食い違い（差し戻しが回数より多いなど）は確かめない（届いたとおりに残し、読む側で見る）。
 */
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
