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

/** 判定か書き込みを頼んだまま、これだけ過ぎても終わらないものは、依頼が失われた（止め札の間に捨てた・受け手が落ちた）とみなす */
const LOST_MS = 6 * 60 * 60_000;

/** 同じスレッドの、今の頭の commit・最後の返信でない組は、もう判定しない。頼んだものは、答えを受けた所が片付けるので、失われたものだけ */
const SUPERSEDE = `UPDATE review_thread_targets SET state = 'moved', updated_at = ?1
  WHERE repository = ?2 AND thread = ?3 AND NOT (sha = ?4 AND last_reply = ?5)
    AND (state = 'found' OR (state = 'asked' AND updated_at <= ?6))`;

const TAKE = `UPDATE review_thread_targets SET state = 'found', batch = ?6, updated_at = ?1
  WHERE repository = ?2 AND thread = ?3 AND sha = ?4 AND last_reply = ?5
    AND (state IN ('found', 'moved') OR (updated_at <= ?7
      AND (state = 'asked' OR (state = 'judged' AND post IN ('waiting', 'replied')))))`;

/**
 * 今の対象のうち、まだ判定を頼んでいないものに、まとめて判定する印を付ける。付けた数を返す。moved は、閉じたスレッドや PR が開き直されて、
 * また今の対象になったもの。書く文は D1 に無いので、書き込みの依頼が失われたものは、判定からやり直す
 */
export async function takeBatch(
  env: Env,
  { sha, now, batch }: { sha: string; now: number; batch: string },
  targets: readonly ThreadTarget[],
): Promise<number> {
  if (targets.length === 0) return 0;
  const repository = repositoryOf(env);
  const at = (t: ThreadTarget) => [now, repository, t.thread, sha, t.lastReply] as const;
  const lost = now - LOST_MS;
  await env.DB.batch(targets.map((t) => env.DB.prepare(SUPERSEDE).bind(...at(t), lost)));
  const taken = await env.DB.batch(
    targets.map((t) => env.DB.prepare(TAKE).bind(...at(t), batch, lost)),
  );
  return taken.reduce((sum, { meta }) => sum + meta.changes, 0);
}

/** 頼みを積めた印。積めなければ付けず、次のきっかけで頼み直す */
export async function noteBatchAsked(env: Env, batch: string, now: number): Promise<void> {
  await env.DB.prepare(
    `UPDATE review_thread_targets SET state = 'asked', updated_at = ?
     WHERE batch = ? AND state = 'found'`,
  )
    .bind(now, batch)
    .run();
}
