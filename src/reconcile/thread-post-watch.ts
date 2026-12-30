import { repositoryOf } from "../repository/repository.ts";
import type { ThreadPostNotice } from "../slack/core/thread-post-notice.ts";

const NEWS_MS = 24 * 60 * 60_000;

type Row = { pr: number; at: number; replies: number; closes: number };

/**
 * 判定をスレッドに書けなかったことの見張り（docs/design/worker.md の「判定をスレッドに書く」）。毎時の仕事が、リポジトリごとに 1 回呼ぶ。
 * 新しい失敗が無ければ ID が変わらず、受け手が 2 通めを捨てる
 */
export async function watchThreadPosts(env: Env, now: number): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT pr, MAX(updated_at) AS at, SUM(failure = 'reply-failed') AS replies,
       SUM(failure = 'close-failed') AS closes
     FROM review_thread_targets
     WHERE repository = ? AND post = 'failed' AND updated_at >= ? GROUP BY pr ORDER BY pr`,
  )
    .bind(repositoryOf(env), now - NEWS_MS)
    .all<Row>();
  for (const { pr, at, replies, closes } of results) {
    const id = `thread-post:${pr}:${at}`;
    await env.SLACK_QUEUE.send({
      kind: "thread-post",
      id,
      pr,
      replies,
      closes,
    } satisfies ThreadPostNotice);
  }
}
