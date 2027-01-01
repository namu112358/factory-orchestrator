import { isPaused } from "../director/contract.ts";
import { judgesReviewThreads } from "../repository/core/feature-settings.ts";
import { repositoryOf } from "../repository/repository.ts";
import { lastWeek, REPLACED, type ThreadReviewRequest } from "./core/thread-review.ts";
import { dropReplaced } from "./thread-review-store.ts";

/** 前の週の判定から見直すものを選び、見直したものに結論を出すよう頼む所。受け手は thread-review.ts */

const CLOSED_LIMIT = 30;
const OPEN_LIMIT = 10;
/** Routine の起動の上限を、実装の Routine と分け合うので、まとめる。読める回数（MAX_READS）も分け合うので、多くはしない */
const BATCH = 5;

/**
 * 書き込みが終わった判定だけ（影を含む）。まだのもの（waiting・replied）と moved は、同じ組のまま判定し直されて控えが替わりうる。
 * 閉じた側は、本当に閉じたものだけ（人に回した・書けなかったものは除く）。影では閉じないので、閉じるはずだったもの
 */
const ENDED = `EXISTS (SELECT 1 FROM review_thread_targets AS t
  WHERE t.repository = j.repository AND t.thread = j.thread AND t.sha = j.sha
    AND t.last_reply = j.last_reply
    AND CASE ?4 WHEN 1 THEN t.post = 'shadow' OR (t.post = 'written' AND t.posted = 'close')
      ELSE t.post IN ('shadow', 'written', 'failed') END)`;

/**
 * 1 つの文で、もう選んだ数を引いた残りだけを選ぶ。週の印を別に持たなくても、毎時に流して増えず、落ちた時間の分は次の時間に選ぶ
 */
const PICK = `INSERT INTO review_thread_reviews
    (repository, thread, sha, last_reply, judged_at, week, closed, state, picked_at)
  SELECT repository, thread, sha, last_reply, judged_at, ?2, ?4, 'picked', ?6
  FROM review_thread_judgments AS j
  WHERE repository = ?1 AND judged_at >= ?2 AND judged_at < ?3 AND (verdict = 'close') = ?4
    AND ${ENDED}
    AND NOT EXISTS (SELECT 1 FROM review_thread_reviews AS r
      WHERE r.repository = j.repository AND r.thread = j.thread AND r.sha = j.sha
        AND r.last_reply = j.last_reply AND r.judged_at = j.judged_at)
  ORDER BY random()
  LIMIT max(0, ?5 - (SELECT COUNT(*) FROM review_thread_reviews
    WHERE repository = ?1 AND week = ?2 AND closed = ?4
      AND failure IS NOT '${REPLACED}'))`;

/** 頼んだまま、これだけ過ぎても終わらないものは、依頼が失われた（止め札の間に捨てた・受け手が落ちた）とみなす */
const LOST_MS = 6 * 60 * 60_000;

/** 結論は 1 度だけなので、後の出来事（開き直し・直し・戻し）が起きるだけの時間を、判定から置く */
const AFTERMATH_MS = 7 * 24 * 60 * 60_000;

/** waiting: 頼む行（?2 は今）・mark: 頼んだことにして、まとまりの印（?3）を付ける・release: 積めなかったまとまりを、頼む前に戻す */
type Step = { kind: ThreadReviewRequest["kind"]; waiting: string; mark: string; release: string };

const REVIEW: Step = {
  kind: "thread-review",
  waiting: `(state = 'picked' OR (state = 'asked' AND asked_at <= ?2 - ${LOST_MS}))`,
  mark: "state = 'asked', asked_at = ?2, batch = ?3",
  release: "state = 'picked' WHERE batch = ?1 AND state = 'asked'",
};

/** 見直しの答えは D1 に固まっているので、閉じた役の理由を見せても、もう変わらない */
const CONCLUSION: Step = {
  kind: "thread-conclusion",
  waiting: `(state = 'reviewed' AND verdict <> 'unknown' AND judged_at <= ?2 - ${AFTERMATH_MS}
    AND (conclusion_state IS NULL
      OR (conclusion_state = 'asked' AND conclusion_asked_at <= ?2 - ${LOST_MS})))`,
  mark: `conclusion_state = 'asked', conclusion_asked_at = ?2, conclusion_batch = ?3,
    agreed = (verdict = 'close') = closed`,
  release: `conclusion_state = NULL
    WHERE conclusion_batch = ?1 AND state = 'reviewed' AND conclusion_state = 'asked'`,
};

/** 見直しで判断できなかったものは、AI に聞かずに、結論も「判断できない」とする */
const SETTLE_UNKNOWN = `UPDATE review_thread_reviews SET conclusion_state = 'concluded',
    conclusion = 'unknown', concluded_at = ?1
  WHERE repository = ?2 AND state = 'reviewed' AND verdict = 'unknown' AND conclusion_state IS NULL`;

async function pick(env: Env, now: number): Promise<void> {
  const { from, until } = lastWeek(now);
  const statement = env.DB.prepare(PICK);
  const picking = (closed: 0 | 1, limit: number) =>
    statement.bind(repositoryOf(env), from, until, closed, limit, now);
  // 先に外すので、空いた枠の代わりも、この回で選ぶ
  await env.DB.batch([dropReplaced(env, now), picking(1, CLOSED_LIMIT), picking(0, OPEN_LIMIT)]);
}

/**
 * 選ぶのと頼んだことにするのを 1 つの文でし、同時に走っても、同じ行を 2 つのまとまりに入れない。印の後に落ちて積めなかった分は、
 * LOST_MS の後に頼み直す。閉じた判定と閉じなかった判定は、混ぜて頼む（並びから判定が分からないように）
 */
async function askSome(env: Env, step: Step, now: number): Promise<boolean> {
  const batch = crypto.randomUUID();
  const { meta } = await env.DB.prepare(
    `UPDATE review_thread_reviews SET ${step.mark} WHERE id IN (
       SELECT id FROM review_thread_reviews WHERE repository = ?1 AND ${step.waiting}
       ORDER BY random() LIMIT ${BATCH})`,
  )
    .bind(repositoryOf(env), now, batch)
    .run();
  if (meta.changes === 0) return false;
  try {
    await env.ISSUE_LABEL_QUEUE.send({ kind: step.kind, batch } satisfies ThreadReviewRequest);
  } catch (error) {
    await env.DB.prepare(`UPDATE review_thread_reviews SET ${step.release}`).bind(batch).run();
    throw error;
  }
  return true;
}

async function askWaiting(env: Env, step: Step, now: number): Promise<void> {
  while (await askSome(env, step, now));
}

/** GitHub に書かないので、影でも見直す */
const isOff = (env: Env): boolean => isPaused(env.DIRECTOR_MODE) || !judgesReviewThreads(env);

async function askConclusions(env: Env, now: number): Promise<void> {
  await env.DB.prepare(SETTLE_UNKNOWN).bind(now, repositoryOf(env)).run();
  await askWaiting(env, CONCLUSION, now);
}

/** 毎時の仕事が、リポジトリごとに 1 回呼ぶ。結論は、時が来たものを頼む */
export async function askThreadReviews(env: Env, now: number): Promise<void> {
  if (isOff(env)) return;
  await pick(env, now);
  await askWaiting(env, REVIEW, now);
  await askConclusions(env, now);
}

/** 見直しが終わったときに、もう時が来ているものは、毎時の仕事を待たずに結論を頼む。頼めなくても、見直しの答えは受け終えているので、投げない */
export async function askNext(
  env: Env,
  kind: ThreadReviewRequest["kind"],
  now: number,
): Promise<void> {
  if (kind !== "thread-review" || isOff(env)) return;
  await askConclusions(env, now).catch((error: unknown) => {
    console.error("見直した判定の結論を頼めませんでした。毎時の仕事が頼み直します", error);
  });
}
