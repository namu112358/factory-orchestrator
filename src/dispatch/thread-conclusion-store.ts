import { repositoryOf } from "../repository/repository.ts";
import type { ChangeFate, OwnPull } from "./core/thread-conclusion.ts";
import type { Verdict } from "./core/thread-post.ts";
import type { JudgedBy } from "./thread-judge-store.ts";
import {
  type At,
  dropReplaced,
  type KeptReview,
  reasonColumns,
  type ReviewFailure,
  type ReviewRow,
  type ReviewTarget,
  SAME_JUDGMENT,
  targetOf,
  UNCONCLUDED,
} from "./thread-review-store.ts";

/** 見直しの結論の状態と結果（D1 の review_thread_reviews の conclusion_*） */

export type ConclusionTarget = ReviewTarget & {
  closed: boolean;
  review: { verdict: string; reason: string | null };
  judge: { verdict: Verdict; reason: string | null; instruction: string | null };
  closing: { closedByApp: boolean; askedAgain: boolean; postId: string | null };
  pull: OwnPull;
};

type Row = ReviewRow & {
  closed: number;
  verdict: string;
  reason: string | null;
  judged: Verdict;
  judge_reason: string | null;
  instruction: string | null;
  closed_by_app: number;
  asked_again: number;
  post_id: string | null;
  pr: number;
  merged: number;
  reverted: number;
  fixed_by: string;
};

const conclusionTarget = (row: Row): ConclusionTarget => ({
  ...targetOf(row),
  closed: row.closed === 1,
  review: { verdict: row.verdict, reason: row.reason },
  judge: { verdict: row.judged, reason: row.judge_reason, instruction: row.instruction },
  closing: {
    closedByApp: row.closed_by_app === 1,
    askedAgain: row.asked_again === 1,
    postId: row.post_id,
  },
  pull: {
    number: row.pr,
    merged: row.merged === 1,
    reverted: row.reverted === 1,
    fixedBy: JSON.parse(row.fixed_by) as number[],
  },
});

/** 書き終えた行の updated_at は、もう変わらない（review-threads-store.ts）。その後に対象になっていれば、開き直されている */
const OPEN = `SELECT r.id, r.thread, r.sha, r.judged_at, r.closed, r.verdict, r.reason,
    j.path, j.line, j.finding_by, j.finding, j.replies, j.code, j.dropped, j.pr,
    j.verdict AS judged, j.reason AS judge_reason, j.instruction, t.post_id,
    coalesce(t.post = 'written' AND t.posted = 'close', 0) AS closed_by_app,
    EXISTS (SELECT 1 FROM review_thread_targets AS n WHERE n.repository = r.repository
      AND n.thread = r.thread AND n.found_at > t.updated_at) AS asked_again,
    EXISTS (SELECT 1 FROM pull_requests AS p WHERE p.repository = r.repository AND p.pr = j.pr
      AND p.merged_at IS NOT NULL) AS merged,
    EXISTS (SELECT 1 FROM pull_outcomes AS o WHERE o.repository = r.repository AND o.pr = j.pr
      AND o.kind = 'reverted') AS reverted,
    (SELECT json_group_array(o.source) FROM pull_outcomes AS o WHERE o.repository = r.repository
      AND o.pr = j.pr AND o.kind = 'caused-fix' AND o.source_kind = 'pull') AS fixed_by
  FROM review_thread_reviews AS r JOIN review_thread_judgments AS j ON ${SAME_JUDGMENT}
  LEFT JOIN review_thread_targets AS t ON t.repository = r.repository AND t.thread = r.thread
    AND t.sha = r.sha AND t.last_reply = r.last_reply
  WHERE r.conclusion_batch = ? AND r.repository = ? AND r.state = 'reviewed' AND ${UNCONCLUDED}
  ORDER BY r.thread, r.id`;

/** このまとまりで、まだ結論の無いもの */
export async function openConclusions(env: Env, { batch, now }: At): Promise<ConclusionTarget[]> {
  const open = env.DB.prepare(OPEN).bind(batch, repositoryOf(env));
  const [, found] = await env.DB.batch<Row>([dropReplaced(env, now), open]);
  return (found?.results ?? []).map(conclusionTarget);
}

/** PR のマージの commit（squash なら、その 1 つ）から引く。ほかの commit は入らない */
export async function fatesOf(
  env: Env,
  shas: readonly string[],
): Promise<ReadonlyMap<string, ChangeFate>> {
  if (shas.length === 0) return new Map();
  const { results } = await env.DB.prepare(
    `SELECT p.merge_sha AS sha, p.pr, EXISTS (SELECT 1 FROM pull_outcomes AS o
         WHERE o.repository = p.repository AND o.pr = p.pr AND o.kind = 'reverted') AS reverted
     FROM pull_requests AS p
     WHERE p.repository = ? AND p.merge_sha IN (SELECT value FROM json_each(?))`,
  )
    .bind(repositoryOf(env), JSON.stringify(shas))
    .all<{ sha: string; pr: number; reverted: number }>();
  return new Map(results.map(({ sha, pr, reverted }) => [sha, { pr, reverted: reverted === 1 }]));
}

const STILL_OPEN = `conclusion_batch = ? AND state = 'reviewed' AND ${UNCONCLUDED}`;

/** AI には聞かず、「判断できない」とする */
export async function noteUnreadableConclusions(
  env: Env,
  { batch, now }: At,
  ids: readonly number[],
): Promise<void> {
  if (ids.length === 0) return;
  const statement = env.DB.prepare(
    `UPDATE review_thread_reviews SET conclusion_state = 'concluded', conclusion = 'unknown',
       conclusion_failure = 'unreadable', concluded_at = ? WHERE id = ? AND ${STILL_OPEN}`,
  );
  await env.DB.batch([dropReplaced(env, now), ...ids.map((id) => statement.bind(now, id, batch))]);
}

export async function noteUnconcluded(
  env: Env,
  { batch, now }: At,
  failure: ReviewFailure,
): Promise<void> {
  const undecided = env.DB.prepare(
    `UPDATE review_thread_reviews SET conclusion_state = 'undecided', conclusion_failure = ?,
       concluded_at = ? WHERE ${STILL_OPEN}`,
  ).bind(failure, now, batch);
  await env.DB.batch([dropReplaced(env, now), undecided]);
}

/** 期限の間際の Routine の答えと Claude API の答えが重なっても、先に残した 1 つだけにする */
export async function noteConclusions(
  env: Env,
  { batch, now, guide, by, model }: At & JudgedBy & { guide: string },
  conclusions: readonly KeptReview[],
): Promise<void> {
  if (conclusions.length === 0) return;
  const statement = env.DB.prepare(
    `UPDATE review_thread_reviews SET conclusion_state = 'concluded', conclusion = ?,
       conclusion_reason = ?, conclusion_reason_dropped = ?, conclusion_guide = ?,
       concluded_by = ?, conclusion_model = ?, concluded_at = ? WHERE id = ? AND ${STILL_OPEN}`,
  );
  await env.DB.batch([
    dropReplaced(env, now),
    ...conclusions.map(({ id, verdict, reason }) =>
      statement.bind(verdict, ...reasonColumns(reason), guide, by, model, now, id, batch),
    ),
  ]);
}
