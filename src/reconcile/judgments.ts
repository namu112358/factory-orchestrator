import { limitMs } from "../flow/core/limits.ts";

/** 週ごとの見直しが、しばらく前の分も見られるだけの間（docs/design/worker.md の「受け口」） */
const KEEP_MS = limitMs("judgment-keep");

/**
 * レビューのスレッドの判定の控えと、その見直しの結果を、期限で消す。どのリポジトリの分も同じ期限なので、台帳によらず表の全部を見る（受け持ちから外れた
 * リポジトリの分も残さない）
 */
export async function forgetJudgments(env: { DB: D1Database }, now: number): Promise<void> {
  const until = now - KEEP_MS;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM review_thread_judgments WHERE judged_at <= ?").bind(until),
    env.DB.prepare("DELETE FROM review_thread_reviews WHERE picked_at <= ?").bind(until),
  ]);
}
