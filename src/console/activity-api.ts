import { targetOf } from "./ask-worker.ts";
import {
  activityOf,
  type FiredPart,
  type MergedPart,
  parseHours,
  type Span,
  spanOf,
} from "./core/activity.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";

/**
 * 期間ごとの自動化の成績（docs/design/console.md の「自動化の成績」）。
 * 記録の綴りは、台帳の行と大文字・小文字が違うことがあるので、区別せずに引く
 */

/**
 * runs には fired_at の索引が無いので、requested_at の索引（runs_requested）で絞る。起動は、頼んでから MAX_FIRE_WAIT_MS（1 時間）
 * であきらめるので、1 日前に頼んだ回まで読めば足りる
 */
const REQUESTED_BEFORE_MS = 24 * 60 * 60 * 1000;

const readFired = (env: PortsEnv, repository: string, { start, step, end }: Span) =>
  env.DB.prepare(
    `SELECT CAST((fired_at - ?2) / ?3 AS INTEGER) AS part, COUNT(*) AS fired FROM runs
     WHERE requested_at >= ?5 AND requested_at < ?4 AND fired_at >= ?2 AND fired_at < ?4
       AND lower(repository) = lower(?1)
     GROUP BY part`,
  )
    .bind(repository, start, step, end, start - REQUESTED_BEFORE_MS)
    .all<FiredPart>();

/** 表にある綴りだけを、主キーの頭を飛び飛びに引いて集める（lower(repository) で絞ると、全部のリポジトリの行を読む） */
const spellings = (name: string, table: "pull_facts" | "pr_revisions"): string =>
  `${name}(repository) AS (
     SELECT MIN(repository) FROM ${table}
     UNION ALL
     SELECT (SELECT MIN(t.repository) FROM ${table} t WHERE t.repository > ${name}.repository)
     FROM ${name} WHERE ${name}.repository IS NOT NULL)`;

/**
 * unattended の数え方は queries/pull-kpi.sql と同じ（一致は test/worker/activity.test.ts が確かめる）。
 * pull_facts には merged_at の索引が無いので、そのリポジトリの行は全部読む
 */
const readMerged = (env: PortsEnv, repository: string, { start, step, end }: Span) =>
  env.DB.prepare(
    `WITH RECURSIVE ${spellings("fact_names", "pull_facts")},
       ${spellings("revision_names", "pr_revisions")},
     merged AS (
       SELECT f.pr, f.merged_at, f.by_person
       FROM fact_names n CROSS JOIN pull_facts f ON f.repository = n.repository
       WHERE lower(n.repository) = lower(?1) AND f.merged_at >= ?2 AND f.merged_at < ?4)
     SELECT CAST((m.merged_at - ?2) / ?3 AS INTEGER) AS part, COUNT(*) AS merged, SUM(1 - m.by_person) AS auto,
       SUM(COALESCE((
         SELECT r.job IN ('implement', 'reassess')
         FROM revision_names n CROSS JOIN pr_revisions v ON v.repository = n.repository AND v.pr = m.pr
           LEFT JOIN runs r ON r.repository = v.repository AND r.issue = v.issue AND r.run = v.run
         WHERE lower(n.repository) = lower(?1) AND v.run IS NOT NULL
         ORDER BY v.seq LIMIT 1), 0)) AS unattended
     FROM merged m GROUP BY part`,
  )
    .bind(repository, start, step, end)
    .all<MergedPart>();

export async function showActivity(
  env: PortsEnv,
  { who, account }: { who: Session; account: string },
  { query, now }: { query: URLSearchParams; now: number },
): Promise<ApiAnswer> {
  const hours = parseHours(query.get("hours"));
  if (hours === null) return refuse(400, "期間（hours）は 6・24・168 のどれかにしてください");
  const target = await targetOf(env, who, account, query.get("repository") ?? "");
  if (target === null) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const { repository } = target;
  const span = spanOf(hours, now);
  const [fired, merged] = await Promise.all([
    readFired(env, repository, span),
    readMerged(env, repository, span),
  ]);
  const body = { repository, hours, ...activityOf(fired.results, merged.results) };
  return { status: 200, body };
}
