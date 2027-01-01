import { isPaused } from "../director/contract.ts";
import { repositoryOf } from "../repository/repository.ts";
import { type ReviewRow, selfReviewAnswer, selfReviewLimit } from "./core/self-review.ts";

/** PR を作り直して重なった記録は、queries/self-review-pairs.sql と同じに、新しい PR の 1 行にまとめる */
const REVIEWS = `
  SELECT MAX(pr) AS pr, clone, name, verdict, head, at, COUNT(*) AS copies
  FROM local_findings
  WHERE repository = ?1 AND kind = 'review' AND name IN ('prereview', 'self-review')
    AND pr IN (
      SELECT pr FROM local_findings
      WHERE repository = ?1 AND kind = 'review' AND name = 'self-review')
  GROUP BY clone, at, name
  ORDER BY at, rowid`;

/**
 * GET /self-review: 書いた本人の自己レビューをするか（docs/design/worker.md）。鍵を見ないわけは `GET /local-ci` と同じ。
 * SELF_REVIEW_LIMIT は wrangler.jsonc に書かない任意の設定なので、生成した Env の型には無い
 */
export async function handleSelfReview(env: Env): Promise<Response> {
  const { SELF_REVIEW_LIMIT } = env as { SELF_REVIEW_LIMIT?: string };
  const limit = isPaused(env.DIRECTOR_MODE) ? 0 : selfReviewLimit(SELF_REVIEW_LIMIT);
  if (limit === 0) return Response.json(selfReviewAnswer(0, []));
  const { results } = await env.DB.prepare(REVIEWS).bind(repositoryOf(env)).all<ReviewRow>();
  return Response.json(selfReviewAnswer(limit, results));
}
