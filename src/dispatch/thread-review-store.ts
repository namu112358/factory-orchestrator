import { repositoryOf } from "../repository/repository.ts";
import type { Kept } from "./core/kept-text.ts";
import type { WriterKind } from "./core/review-threads.ts";
import type { KeptTexts } from "./core/thread-judge.ts";
import type { Reviewed } from "./core/thread-review.ts";
import type { JudgeFailure } from "./judge-failure.ts";
import type { JudgedBy } from "./thread-judge-store.ts";

/** 判定の見直しの状態と結果（D1 の review_thread_reviews） */

/** 見直す控え。閉じた役の判定・理由・指示の文は、材料に混ざらないよう、ここで読まない */
export type ReviewTarget = {
  id: number;
  thread: string;
  sha: string;
  judgedAt: number;
  kept: { path: string; line: number | null; findingBy: WriterKind } & Pick<
    KeptTexts,
    "finding" | "replies" | "code" | "dropped"
  >;
};

export type ReviewRow = {
  id: number;
  thread: string;
  sha: string;
  judged_at: number;
  path: string;
  line: number | null;
  finding_by: WriterKind;
  finding: string | null;
  replies: string;
  code: string | null;
  dropped: string;
};

export const SAME_JUDGMENT = `j.repository = r.repository AND j.thread = r.thread AND j.sha = r.sha
  AND j.last_reply = r.last_reply AND j.judged_at = r.judged_at`;

/** 選んだ後に控えが消えたか、判定し直されて替わった。判断できなかったもの（unreadable）と分け、選ぶ件数にも、結論の割合にも数えない */
export const REPLACED = "replaced";

/** 見直して、まだ結論の無いもの */
export const UNCONCLUDED = "coalesce(conclusion_state, 'asked') = 'asked'";

/** 終わりを書くときは、これを同じまとまりの先頭に置く。頼んでいる間に替わったものに、結果を付けないため */
export const dropReplaced = (env: Env, now: number): D1PreparedStatement =>
  env.DB.prepare(
    `UPDATE review_thread_reviews AS r SET state = 'undecided', failure = '${REPLACED}',
       reviewed_at = ?1
     WHERE r.repository = ?2 AND (r.state IN ('picked', 'asked')
         OR (r.state = 'reviewed' AND ${UNCONCLUDED}))
       AND NOT EXISTS (SELECT 1 FROM review_thread_judgments AS j WHERE ${SAME_JUDGMENT})`,
  ).bind(now, repositoryOf(env));

export function targetOf(row: ReviewRow): ReviewTarget {
  const { id, thread, sha, judged_at: judgedAt, path, line, finding, code } = row;
  const replies = JSON.parse(row.replies) as KeptTexts["replies"];
  const dropped = JSON.parse(row.dropped) as KeptTexts["dropped"];
  const kept = { path, line, findingBy: row.finding_by, finding, replies, code, dropped };
  return { id, thread, sha, judgedAt, kept };
}

export type At = { batch: string; now: number };

/** このまとまりで、まだ見直していないもの。選んだ順（閉じた判定が先）では並べない */
export async function openReviews(env: Env, { batch, now }: At): Promise<ReviewTarget[]> {
  const open = env.DB.prepare(
    `SELECT r.id, r.thread, r.sha, r.judged_at, j.path, j.line, j.finding_by, j.finding, j.replies,
       j.code, j.dropped
     FROM review_thread_reviews AS r JOIN review_thread_judgments AS j ON ${SAME_JUDGMENT}
     WHERE r.batch = ? AND r.repository = ? AND r.state IN ('picked', 'asked')
     ORDER BY r.thread, r.id`,
  ).bind(batch, repositoryOf(env));
  const [, found] = await env.DB.batch<ReviewRow>([dropReplaced(env, now), open]);
  return (found?.results ?? []).map(targetOf);
}

/** AI には聞かず、「判断できない」とする */
export async function noteUnreadable(
  env: Env,
  { batch, now }: At,
  ids: readonly number[],
): Promise<void> {
  if (ids.length === 0) return;
  const statement = env.DB.prepare(
    `UPDATE review_thread_reviews SET state = 'reviewed', verdict = 'unknown',
       failure = 'unreadable', reviewed_at = ?1
     WHERE id = ?2 AND batch = ?3 AND state IN ('picked', 'asked')`,
  );
  await env.DB.batch([dropReplaced(env, now), ...ids.map((id) => statement.bind(now, id, batch))]);
}

/** どの方法でも答えを得られなかった理由 */
export type ReviewFailure = Exclude<JudgeFailure, "retry"> | "no-key" | "unusable";

export async function noteUnreviewed(
  env: Env,
  { batch, now }: At,
  failure: ReviewFailure,
): Promise<void> {
  const undecided = env.DB.prepare(
    `UPDATE review_thread_reviews SET state = 'undecided', failure = ?, reviewed_at = ?
     WHERE batch = ? AND state IN ('picked', 'asked')`,
  ).bind(failure, now, batch);
  await env.DB.batch([dropReplaced(env, now), undecided]);
}

export type KeptReview = Pick<Reviewed, "id" | "verdict"> & { reason: Kept };

/** 残した理由の文と、残さなかったわけ */
export const reasonColumns = (reason: Kept): [string | null, string | null] =>
  "text" in reason ? [reason.text, null] : [null, reason.dropped];

/** Routine のモデルは分からず、選べもしないので、どちらも Routine なら同じとみなす。片方だけが Routine なら、分からない（NULL） */
const REVIEWED = `UPDATE review_thread_reviews AS r SET state = 'reviewed', verdict = ?1, reason = ?2,
    reason_dropped = ?3, guide = ?4, reviewed_by = ?5, model = ?6, reviewed_at = ?7,
    same_model = (SELECT CASE WHEN j.judged_by <> ?5 THEN NULL WHEN ?5 = 'routine' THEN 1
        ELSE j.model = ?6 END
      FROM review_thread_judgments AS j WHERE ${SAME_JUDGMENT})
  WHERE id = ?8 AND batch = ?9 AND state IN ('picked', 'asked')`;

/** 期限の間際の Routine の答えと Claude API の答えが重なっても、先に残した 1 つだけにする */
export async function noteReviews(
  env: Env,
  { batch, now, guide, by, model }: At & JudgedBy & { guide: string },
  reviews: readonly KeptReview[],
): Promise<void> {
  if (reviews.length === 0) return;
  const statement = env.DB.prepare(REVIEWED);
  await env.DB.batch([
    dropReplaced(env, now),
    ...reviews.map(({ id, verdict, reason }) =>
      statement.bind(verdict, ...reasonColumns(reason), guide, by, model, now, id, batch),
    ),
  ]);
}
