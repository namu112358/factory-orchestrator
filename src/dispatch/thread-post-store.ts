import { repositoryOf } from "../repository/repository.ts";
import type { PostedBefore, ThreadPostRequest, Verdict } from "./core/thread-post.ts";

/** スレッドの判定を GitHub に書いたかの記録（D1 の review_thread_targets の post） */

/** 1 つの頼みを書いている受け手の印の長さ。重なった頼みが、返信を 2 つ付けないため */
export const POST_LEASE_MS = 5 * 60_000;

const OPEN = "post_id = ? AND repository = ? AND post IN ('waiting', 'replied')";

type Claimed = { judged: Verdict; replied: boolean };

/** busy: 別の受け手が書いている・none: もう書き終えたか、使わなかった判定 */
export async function claimPost(
  env: Env,
  id: string,
  now: number,
): Promise<Claimed | "busy" | "none"> {
  const at = [id, repositoryOf(env)];
  const taken = await env.DB.prepare(
    `UPDATE review_thread_targets SET post_until = ? WHERE ${OPEN}
       AND (post_until IS NULL OR post_until <= ?) RETURNING verdict, post`,
  )
    .bind(now + POST_LEASE_MS, ...at, now)
    .first<{ verdict: Verdict; post: string }>();
  if (taken !== null) return { judged: taken.verdict, replied: taken.post === "replied" };
  const open = await env.DB.prepare(`SELECT 1 FROM review_thread_targets WHERE ${OPEN}`)
    .bind(...at)
    .first();
  return open === null ? "none" : "busy";
}

export async function postedBefore(
  env: Env,
  { id, thread }: ThreadPostRequest,
): Promise<PostedBefore> {
  const { results } = await env.DB.prepare(
    `SELECT posted, post, failure FROM review_thread_targets
     WHERE repository = ? AND thread = ? AND posted IS NOT NULL AND post_id <> ?
     ORDER BY updated_at DESC`,
  )
    .bind(repositoryOf(env), thread, id)
    .all<{ posted: Verdict; post: string; failure: string | null }>();
  return {
    instructs: results.filter(({ posted }) => posted === "instruct").length,
    unclosed: results[0]?.failure === "close-failed",
    closed: results.some(({ posted, post }) => posted === "close" && post === "written"),
  };
}

type At = { id: string; now: number };

/** 返信した印。閉じるのは、この後 */
export async function noteReplied(env: Env, { id, now }: At, posted: Verdict): Promise<void> {
  await env.DB.prepare(
    `UPDATE review_thread_targets SET post = 'replied', posted = ?, updated_at = ? WHERE ${OPEN}`,
  )
    .bind(posted, now, id, repositoryOf(env))
    .run();
}

/** moved は、同じ頭の commit と返信のままでも（書き込みの権限の無い人の返信・書き換え）、次に探したときに判定し直す */
export async function endPost(
  env: Env,
  { id, now }: At,
  post: "written" | "shadow" | "moved" | "failed",
): Promise<void> {
  await env.DB.prepare(
    `UPDATE review_thread_targets SET post = ?1, updated_at = ?2,
       state = CASE ?1 WHEN 'moved' THEN 'moved' ELSE state END,
       failure = CASE WHEN ?1 <> 'failed' THEN failure
         WHEN post = 'replied' THEN 'close-failed' ELSE 'reply-failed' END
     WHERE post_id = ?3 AND repository = ?4 AND post IN ('waiting', 'replied')`,
  )
    .bind(post, now, id, repositoryOf(env))
    .run();
}
