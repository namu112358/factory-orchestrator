import { isPaused } from "../director/contract.ts";
import { REPLACED } from "../dispatch/core/thread-review.ts";
import { judgesReviewThreads } from "../repository/core/feature-settings.ts";
import { repositoryOf } from "../repository/repository.ts";
import { pickedUntil, type ReviewedRow, weekNotices } from "./core/thread-review-week.ts";

type Row = Omit<ReviewedRow, "closed"> & { closed: number };

/** 控えは、結論の後に判定し直されて替わりうるが、スレッドの URL と PR は変わらないので、judged_at では結ばない */
const UNSENT = `SELECT r.week, r.closed, r.conclusion, j.pr, j.url,
    r.judged_at - t.found_at AS judgingMs,
    CASE WHEN r.conclusion_state = 'concluded' THEN 'concluded'
      WHEN r.state = 'undecided' OR r.conclusion_state = 'undecided' THEN 'undecided'
      ELSE 'waiting' END AS outcome
  FROM review_thread_reviews AS r
  LEFT JOIN review_thread_judgments AS j ON j.repository = r.repository AND j.thread = r.thread
    AND j.sha = r.sha AND j.last_reply = r.last_reply
  LEFT JOIN review_thread_targets AS t ON t.repository = r.repository AND t.thread = r.thread
    AND t.sha = r.sha AND t.last_reply = r.last_reply
  WHERE r.repository = ?1 AND r.week < ?2 AND r.failure IS NOT '${REPLACED}'
    AND NOT EXISTS (SELECT 1 FROM slack_notices AS s WHERE s.repository = r.repository
      AND s.id = 'thread-review:' || r.week AND s.result IN ('sent', 'skipped', 'gave-up'))
  ORDER BY r.week, r.thread, r.id`;

/**
 * 判定の見直しの結果を、週に 1 通知らせる（docs/design/worker.md の「見直しの結果の知らせ」）。毎時の仕事が、リポジトリごとに 1 回呼ぶ。
 * 送る前にもう 1 度積んでも、ID が同じなので、受け手が 2 通めを捨てる
 */
export async function watchThreadReviews(env: Env, now: number): Promise<void> {
  // 止め札の間に積むと、送らなかった週として終わり、再開しても送られない
  if (isPaused(env.DIRECTOR_MODE) || !judgesReviewThreads(env)) return;
  const { results } = await env.DB.prepare(UNSENT)
    .bind(repositoryOf(env), pickedUntil(now))
    .all<Row>();
  const rows = results.map((row) => ({ ...row, closed: row.closed === 1 }));
  for (const notice of weekNotices(rows, now)) await env.SLACK_QUEUE.send(notice);
}
