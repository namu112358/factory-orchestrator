import { repositoryOf } from "../repository/repository.ts";
import type { ThreadTarget } from "./core/review-threads.ts";

const FOUND = `INSERT INTO review_thread_targets
    (repository, thread, sha, last_reply, pr, round, state, found_at, updated_at)
  VALUES (?1, ?2, ?3, ?4, ?5,
    1 + (SELECT COUNT(*) FROM review_thread_targets WHERE repository = ?1 AND thread = ?2),
    'found', ?6, ?6)
  ON CONFLICT (repository, thread, sha, last_reply) DO NOTHING`;

/** 対象を残し、新しく入った数を返す。同じスレッド・頭の commit・最後の返信の組は、2 度入れない */
export async function noteThreadTargets(
  env: Env,
  { pr, sha, now }: { pr: number; sha: string; now: number },
  targets: readonly ThreadTarget[],
): Promise<number> {
  if (targets.length === 0) return 0;
  const statement = env.DB.prepare(FOUND);
  const results = await env.DB.batch(
    targets.map((t) => statement.bind(repositoryOf(env), t.thread, sha, t.lastReply, pr, now)),
  );
  return results.reduce((sum, { meta }) => sum + meta.changes, 0);
}
