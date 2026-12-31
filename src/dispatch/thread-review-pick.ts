import { isPaused } from "../director/contract.ts";
import { judgesReviewThreads, repositoryOf } from "../repository/repository.ts";
import { lastWeek, type ThreadReviewRequest } from "./core/thread-review.ts";

/** 前の週の判定から、見直すものを選んで頼む所。毎時の仕事が、リポジトリごとに 1 回呼ぶ（受け手は thread-review.ts） */

const CLOSED_LIMIT = 30;
const OPEN_LIMIT = 10;
/** Routine の起動の上限を、実装の Routine と分け合うので、まとめる。読める回数（MAX_READS）も分け合うので、多くはしない */
const BATCH = 5;

/**
 * 1 つの文で、もう選んだ数を引いた残りだけを選ぶ。週の印を別に持たなくても、毎時に流して増えず、落ちた時間の分は次の時間に選ぶ
 */
const PICK = `INSERT INTO review_thread_reviews
    (repository, thread, sha, last_reply, judged_at, week, closed, state, picked_at)
  SELECT repository, thread, sha, last_reply, judged_at, ?2, ?4, 'picked', ?6
  FROM review_thread_judgments AS j
  WHERE repository = ?1 AND judged_at >= ?2 AND judged_at < ?3 AND (verdict = 'close') = ?4
    AND NOT EXISTS (SELECT 1 FROM review_thread_reviews AS r
      WHERE r.repository = j.repository AND r.thread = j.thread AND r.sha = j.sha
        AND r.last_reply = j.last_reply AND r.judged_at = j.judged_at)
  ORDER BY random()
  LIMIT max(0, ?5 - (SELECT COUNT(*) FROM review_thread_reviews
    WHERE repository = ?1 AND week = ?2 AND closed = ?4))`;

/** 頼んだまま、これだけ過ぎても終わらないものは、依頼が失われた（止め札の間に捨てた・受け手が落ちた）とみなす */
const LOST_MS = 6 * 60 * 60_000;

const WAITING = "(state = 'picked' OR (state = 'asked' AND asked_at <= ?2))";

async function pick(env: Env, now: number): Promise<void> {
  const { from, until } = lastWeek(now);
  const statement = env.DB.prepare(PICK);
  const picking = (closed: 0 | 1, limit: number) =>
    statement.bind(repositoryOf(env), from, until, closed, limit, now);
  await env.DB.batch([picking(1, CLOSED_LIMIT), picking(0, OPEN_LIMIT)]);
}

/** 印は積む前に付け、頼んだことは積んだ後に残す。積めなければ、次の時間に頼み直す */
async function ask(env: Env, ids: readonly number[], now: number): Promise<void> {
  const batch = crypto.randomUUID();
  const mark = env.DB.prepare(
    `UPDATE review_thread_reviews SET state = 'picked', batch = ?3 WHERE id = ?1 AND ${WAITING}`,
  );
  await env.DB.batch(ids.map((id) => mark.bind(id, now - LOST_MS, batch)));
  await env.ISSUE_LABEL_QUEUE.send({ kind: "thread-review", batch } satisfies ThreadReviewRequest);
  await env.DB.prepare(
    `UPDATE review_thread_reviews SET state = 'asked', asked_at = ?1
     WHERE batch = ?2 AND state = 'picked'`,
  )
    .bind(now, batch)
    .run();
}

/** GitHub に書かないので、影でも見直す。閉じた判定と閉じなかった判定は、混ぜて頼む（並びから判定が分からないように） */
export async function askThreadReviews(env: Env, now: number): Promise<void> {
  if (isPaused(env.DIRECTOR_MODE) || !judgesReviewThreads(env)) return;
  await pick(env, now);
  const { results } = await env.DB.prepare(
    `SELECT id FROM review_thread_reviews WHERE repository = ?1 AND ${WAITING} ORDER BY random()`,
  )
    .bind(repositoryOf(env), now - LOST_MS)
    .all<{ id: number }>();
  const ids = results.map(({ id }) => id);
  for (let at = 0; at < ids.length; at += BATCH) await ask(env, ids.slice(at, at + BATCH), now);
}
