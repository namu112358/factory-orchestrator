/** POST /work: 人と進めるセッションが、今の作業の種類と題を伝える（docs/design/worker.md） */
import { checkKey } from "../ingest/ingest.ts";
import { rejectJson } from "../ingest/rejection.ts";
import { repositoryOf } from "../repository/repository.ts";
import { parseSessionWork } from "./core/session-work.ts";
import { PULL_KEY_HEADER, type SessionKeyEnv } from "./session-pull.ts";

export async function handleSessionWork(
  request: Request,
  given: Env,
  now: () => number = Date.now,
): Promise<Response> {
  const env: Env & SessionKeyEnv = given;
  const keyFailure = await checkKey(env.SESSION_PULL_KEY, request.headers.get(PULL_KEY_HEADER));
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const work = parseSessionWork(await request.json().catch(() => null));
  if (work === null) return rejectJson("本文の形が合いません", 400, "bad-shape");
  try {
    // 同じ作業を続けて伝えても、行を分けない
    await env.DB.prepare(
      `INSERT INTO session_works (repository, session_id, at, kind, title, pr)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
       WHERE (?1, ?4, ?5, ?6) IS NOT (SELECT repository, kind, title, pr FROM session_works
         WHERE session_id = ?2 ORDER BY at DESC LIMIT 1)
       ON CONFLICT DO UPDATE SET repository = excluded.repository, kind = excluded.kind,
         title = excluded.title, pr = excluded.pr`,
    )
      .bind(repositoryOf(env), work.session_id, now(), work.kind, work.title, work.pr ?? null)
      .run();
  } catch (error) {
    console.error("セッションの作業を D1 に書けませんでした", error);
    return Response.json({ error: "記録できませんでした", reason: "not-stored" }, { status: 503 });
  }
  return Response.json({ recorded: true });
}
