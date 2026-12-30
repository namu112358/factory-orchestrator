const DAY = 24 * 60 * 60 * 1000;
/** 週ごとの見直しが、しばらく前の分も見られるだけの間（docs/design/worker.md の「受け口」） */
const KEEP_DAYS = 90;

/**
 * レビューのスレッドの判定の控えを、期限で消す。どのリポジトリの分も同じ期限なので、台帳によらず表の全部を見る（受け持ちから外れた
 * リポジトリの分も残さない）
 */
export async function forgetJudgments(env: { DB: D1Database }, now: number): Promise<void> {
  await env.DB.prepare("DELETE FROM review_thread_judgments WHERE judged_at <= ?")
    .bind(now - KEEP_DAYS * DAY)
    .run();
}
