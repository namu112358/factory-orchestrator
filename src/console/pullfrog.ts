import { PULLFROG_APP_SLUG, PULLFROG_REVIEWER } from "../flow/core/rules.ts";
import { RECENT_CTE } from "./tools.ts";

/**
 * Pullfrog が入っているか（docs/design/console.md の「ラベルを付けるかを切り替える」）。推奨するツールの「動作中」（core/tools.ts）が
 * 待つ合否のチェックだけを見るのと違い、設定によらず、Pullfrog の残した跡を何でも数える
 */
const RECENT_ISSUES = 20;

type PullfrogTrace = {
  /** false は「入っていない」でなく、跡が無くて分からない */
  found: boolean;
  /** 直近の Issue に、最後にラベルを付けた時刻 */
  labeled_at: number | null;
};

export const NO_TRACE: PullfrogTrace = { found: false, labeled_at: null };

type Row = { repository: string; seen: number; labeled_at: number | null };

export async function pullfrogTraces(
  env: { DB: D1Database },
  repositories: readonly string[],
): Promise<Map<string, PullfrogTrace>> {
  const found = await env.DB.prepare(
    `${RECENT_CTE}
     SELECT asked.value AS repository,
       EXISTS (SELECT 1 FROM recent r CROSS JOIN check_results c
         ON c.repository = r.repository AND c.pr = r.pr
         WHERE r.repository = asked.value AND c.app_slug = ?2)
       OR EXISTS (SELECT 1 FROM recent r CROSS JOIN reviews v
         ON v.repository = r.repository AND v.pr = r.pr
         WHERE r.repository = asked.value AND v.reviewer = ?3) AS seen,
       (SELECT MAX(e.received_at) FROM github_events e
         WHERE e.repository = asked.value AND e.event = 'issues' AND e.action = 'labeled' AND e.sender = ?3
           AND e.issue IN (SELECT DISTINCT issue FROM github_events
             WHERE repository = asked.value AND issue IS NOT NULL
             ORDER BY issue DESC LIMIT ${RECENT_ISSUES})) AS labeled_at
     FROM json_each(?1) asked`,
  )
    .bind(JSON.stringify(repositories), PULLFROG_APP_SLUG, PULLFROG_REVIEWER)
    .all<Row>();
  return new Map(
    found.results.map(({ repository, seen, labeled_at }) => [
      repository,
      { found: seen === 1 || labeled_at !== null, labeled_at },
    ]),
  );
}
