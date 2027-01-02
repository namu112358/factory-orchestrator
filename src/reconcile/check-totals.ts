import { COUNTED_CHECK, TOTAL_LIMITS, totalsUntil } from "./core/check-totals.ts";

/** 同じ batch の中では控えが最後に増えるので、3 つの文はどれも同じ行を選ぶ */
const PICKED = `(SELECT id, repository, pr, sha, name, conclusion, started_at, completed_at FROM check_results
  WHERE ${COUNTED_CHECK} AND completed_at <= ?1
    AND NOT EXISTS (SELECT 1 FROM check_totaled AS k WHERE k.id = check_results.id)
  ORDER BY id LIMIT ?2)`;

const STATEMENTS = [
  `INSERT INTO check_day_totals (repository, pr, day, ms)
   SELECT repository, pr, date(completed_at / 1000, 'unixepoch') AS day,
     SUM(COALESCE(MAX(completed_at - started_at, 0), 0))
   FROM ${PICKED} WHERE true GROUP BY repository, pr, day
   ON CONFLICT (repository, pr, day) DO UPDATE SET ms = ms + excluded.ms`,
  `INSERT INTO check_first_ends (repository, pr, sha, completed_at)
   SELECT repository, pr, sha, MIN(completed_at)
   FROM ${PICKED} WHERE name = 'check' AND conclusion IN ('success', 'failure') AND sha IS NOT NULL
   GROUP BY repository, pr, sha
   ON CONFLICT (repository, pr, sha) DO UPDATE SET completed_at = excluded.completed_at
     WHERE excluded.completed_at < check_first_ends.completed_at`,
  `INSERT INTO check_totaled (id) SELECT id FROM ${PICKED}`,
];

/**
 * 30 日たったチェックを、CI の時間の合計に入れる（docs/design/records.md の「CI の時間の合計」）。合計と控えを 1 つの batch
 * （トランザクション）で書くので、途中で落ちても、D1 を共有する Worker が重なっても、1 行は 1 回だけ入る。
 * リポジトリでは分けない（受け持ちから外れたリポジトリの分も入れる）
 */
export async function keepCheckTotals(
  env: { DB: D1Database },
  now: number,
  limits: { rows: number; batches: number } = TOTAL_LIMITS,
): Promise<void> {
  const until = totalsUntil(now);
  for (let i = 0; i < limits.batches; i++) {
    const results = await env.DB.batch(
      STATEMENTS.map((sql) => env.DB.prepare(sql).bind(until, limits.rows)),
    );
    if (results[2].meta.changes < limits.rows) return;
  }
}
