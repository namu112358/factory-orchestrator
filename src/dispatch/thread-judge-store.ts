import { repositoryOf } from "../repository/repository.ts";
import type { ReviewThread } from "./core/review-threads.ts";
import type { KeptTexts, Settled } from "./core/thread-judge.ts";
import type { JudgeFailure } from "./judge-failure.ts";

/** スレッドの判定の状態（D1 の review_thread_targets）と、後から判定し直すための控え（review_thread_judgments） */

/** no-key: Routine で判定できず、代わりのキーも無い・unusable: AI の答えに、使える判定が無かった */
type Failure = Exclude<JudgeFailure, "retry"> | "no-key" | "unusable";

/** このまとまりで、まだ判定していないスレッド */
export async function openThreads(
  env: Env,
  batch: string,
): Promise<{ sha: string; threads: string[] }> {
  const { results } = await env.DB.prepare(
    `SELECT thread, sha FROM review_thread_targets
     WHERE batch = ? AND repository = ? AND state IN ('found', 'asked')`,
  )
    .bind(batch, repositoryOf(env))
    .all<{ thread: string; sha: string }>();
  return { sha: results[0]?.sha ?? "", threads: results.map((row) => row.thread) };
}

/** found に戻したものは、次に探したときに、新しいまとまりで判定し直す */
export async function releaseThreads(
  env: Env,
  { batch, now }: { batch: string; now: number },
  released: { found: readonly string[]; moved: readonly string[] },
): Promise<void> {
  const statement = env.DB.prepare(
    `UPDATE review_thread_targets SET state = ?1, batch = NULL, updated_at = ?2
     WHERE batch = ?3 AND thread = ?4 AND state IN ('found', 'asked')`,
  );
  const all = (["found", "moved"] as const).flatMap((state) =>
    released[state].map((thread) => statement.bind(state, now, batch, thread)),
  );
  if (all.length > 0) await env.DB.batch(all);
}

export async function noteUndecided(
  env: Env,
  { batch, now }: { batch: string; now: number },
  failure: Failure,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE review_thread_targets SET state = 'undecided', failure = ?, updated_at = ?
     WHERE batch = ? AND state IN ('found', 'asked')`,
  )
    .bind(failure, now, batch)
    .run();
}

export type JudgedBy = { by: "routine" | "claude"; model: string | null };

type Judgment = {
  thread: ReviewThread;
  settled: Settled;
  texts: KeptTexts;
};

type Judged = {
  baseSha: string;
  batch: string;
  now: number;
  /** 判定の手順の版 */
  guide: string;
  judgedBy: JudgedBy;
};

const KEEP = `INSERT INTO review_thread_judgments (repository, thread, sha, last_reply, pr, base_sha,
    url, path, line, finding_by, finding, replies, code, answered, verdict, reason, instruction,
    dropped, guide, model, judged_by, judged_at)
  SELECT repository, thread, sha, last_reply, pr, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
    ?14, ?15, ?16, ?17, ?18, ?19
  FROM review_thread_targets WHERE batch = ?1 AND thread = ?2 AND state IN ('found', 'asked')
  ON CONFLICT DO NOTHING`;

const DECIDE = `UPDATE review_thread_targets SET state = 'judged', verdict = ?1, judged_by = ?2,
    updated_at = ?3
  WHERE batch = ?4 AND thread = ?5 AND state IN ('found', 'asked')`;

/** 期限の間際の Routine の答えと Claude API の答えが重なっても、先に残した 1 つだけにする（控えと結果は、1 つのまとまりで書く） */
export async function noteJudgments(
  env: Env,
  at: Judged,
  judgments: readonly Judgment[],
): Promise<void> {
  if (judgments.length === 0) return;
  const { by, model } = at.judgedBy;
  await env.DB.batch(
    judgments.flatMap(({ thread, settled, texts }) => [
      env.DB.prepare(KEEP).bind(
        at.batch,
        thread.id,
        at.baseSha,
        thread.finding.url,
        thread.path,
        thread.line,
        thread.finding.by,
        texts.finding,
        JSON.stringify(texts.replies),
        texts.code,
        settled.answered,
        settled.verdict,
        texts.reason,
        texts.instruction,
        JSON.stringify(texts.dropped),
        at.guide,
        model,
        by,
        at.now,
      ),
      env.DB.prepare(DECIDE).bind(settled.verdict, by, at.now, at.batch, thread.id),
    ]),
  );
}
