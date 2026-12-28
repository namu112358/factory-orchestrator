/** 会話で進めた PR に、会話がまだ手を動かしているか（docs/design/director.md の「会話で進めた PR」） */
import { repositoryOf } from "../repository/repository.ts";

/**
 * その PR を作った・続けた会話（`POST /pull` を呼んだセッション）が、最後に動いた時刻。結んだ会話が無い・記録が無ければ null。
 * 読めなければ投げる（呼び手が、まだ動いているものとして待つ）
 */
export async function sessionActiveAt(env: Env, pr: number): Promise<number | null> {
  // otel_events は多いので、会話ごとに索引（session_id, at）のいちばん後ろだけを読む
  const row = await env.DB.prepare(
    `SELECT MAX(COALESCE((SELECT MAX(e.at) FROM otel_events AS e WHERE e.session_id = p.session_id), p.at)) AS at
     FROM session_pulls AS p WHERE p.repository = ? AND p.pr = ?`,
  )
    .bind(repositoryOf(env), pr)
    .first<{ at: number | null }>();
  return row?.at ?? null;
}
