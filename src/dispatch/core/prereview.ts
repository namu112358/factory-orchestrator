import * as v from "valibot";

import { intAtLeast, record } from "../../flow/core/schema.ts";

export type PreReviewResult = "passed" | "skipped" | "gave-up";

const PRE_REVIEW_RESULTS: readonly PreReviewResult[] = ["passed", "skipped", "gave-up"];

/** 回数の上限（これより大きい値は、形が合わないとして捨てる）。手順では 3 回で止めるので、十分に大きく取る */
export const MAX_PRE_REVIEW_ROUNDS = 100;
/** 止める指摘の件数の合計の上限（同じ） */
export const MAX_PRE_REVIEW_BLOCKING = 10_000;

/** 形の合わない項目は無いものとして読む */
const field = <S extends v.GenericSchema>(schema: S) => v.fallback(v.optional(schema), undefined);

const count = (max: number) => v.pipe(intAtLeast(0), v.maxValue(max));

/** 合う項目が 1 つも無ければ undefined */
export const PreReviewSchema = v.pipe(
  record({
    rounds: field(count(MAX_PRE_REVIEW_ROUNDS)),
    rejections: field(count(MAX_PRE_REVIEW_ROUNDS)),
    result: field(v.picklist(PRE_REVIEW_RESULTS)),
    blocking: field(count(MAX_PRE_REVIEW_BLOCKING)),
  }),
  v.transform(({ rounds, rejections, result, blocking }) => {
    const out = {
      ...(rounds === undefined ? {} : { rounds }),
      ...(rejections === undefined ? {} : { rejections }),
      ...(result === undefined ? {} : { result }),
      ...(blocking === undefined ? {} : { blocking }),
    };
    return Object.keys(out).length > 0 ? out : undefined;
  }),
);

/**
 * push の前のレビューの結果。実装と直しの Routine が、`/done` の本文の任意の項目 `prereview` で知らせる。
 * 指摘の本文は受けない（数だけ）。
 * - rounds: レビュー役に見せた回数（飛ばしたときは 0）
 * - result: skipped はレビュー役を呼べず飛ばした・gave-up は 3 回続けて差し戻され、push せずに止めた
 * - blocking: 差し戻しで受けた止める指摘の件数の合計
 *
 * 形の合わない項目は捨てる（`/done` そのものは受ける。記録のために仕事の終わりを落とさない）。
 */
export type PreReview = NonNullable<v.InferOutput<typeof PreReviewSchema>>;

/** 項目の間の食い違い（差し戻しが回数より多いなど）は確かめない（届いたとおりに残し、読む側で見る） */
export function parsePreReview(input: unknown): PreReview | undefined {
  const parsed = v.safeParse(PreReviewSchema, input);
  return parsed.success ? parsed.output : undefined;
}
