import { isPaused } from "../director/contract.ts";
import { judgesReviewThreads } from "../repository/core/feature-settings.ts";
import { repositoryOf } from "../repository/repository.ts";
import { lastWeek } from "./core/thread-review.ts";

const CLOSED_LIMIT = 30;
const OPEN_LIMIT = 10;

/** 本当に閉じたものだけ（人に回した・書けなかった・書く前に替わったものは除く）。影では閉じないので、閉じるはずだったもの */
const CLOSED = `verdict = 'close' AND EXISTS (SELECT 1 FROM review_thread_targets AS t
  WHERE t.repository = j.repository AND t.thread = j.thread AND t.sha = j.sha
    AND t.last_reply = j.last_reply
    AND (t.post = 'shadow' OR (t.post = 'written' AND t.posted = 'close')))`;

/**
 * 1 つの文で、もう選んだ数を引いた残りだけを選ぶ。週の印を別に持たなくても、毎時に流して増えず、落ちた時間の分は次の時間に選ぶ
 */
const PICK = `INSERT INTO review_thread_reviews
    (repository, thread, sha, last_reply, judged_at, week, closed, state, picked_at)
  SELECT repository, thread, sha, last_reply, judged_at, ?2, ?4, 'picked', ?6
  FROM review_thread_judgments AS j
  WHERE repository = ?1 AND judged_at >= ?2 AND judged_at < ?3 
    AND CASE ?4 WHEN 1 THEN ${CLOSED} ELSE verdict <> 'close' END
    AND NOT EXISTS (SELECT 1 FROM review_thread_reviews AS r
      WHERE r.repository = j.repository AND r.thread = j.thread AND r.sha = j.sha
        AND r.last_reply = j.last_reply AND r.judged_at = j.judged_at)
  ORDER BY random()
  LIMIT max(0, ?5 - (SELECT COUNT(*) FROM review_thread_reviews
    WHERE repository = ?1 AND week = ?2 AND closed = ?4))`;

/**
 * 前の週の判定から、見直すものを選ぶ。毎時の仕事が、リポジトリごとに 1 回呼ぶ（docs/design/worker.md の「判定の週ごとの見直し」）。
 * GitHub に書かないので、影でも選ぶ
 */
export async function pickThreadReviews(env: Env, now: number): Promise<void> {
  if (isPaused(env.DIRECTOR_MODE) || !judgesReviewThreads(env)) return;
  const { from, until } = lastWeek(now);
  const statement = env.DB.prepare(PICK);
  const picking = (closed: 0 | 1, limit: number) =>
    statement.bind(repositoryOf(env), from, until, closed, limit, now);
  await env.DB.batch([picking(1, CLOSED_LIMIT), picking(0, OPEN_LIMIT)]);
}
