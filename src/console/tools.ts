import { type Naming, parseNaming } from "../repository/core/naming.ts";
import { parseSettings } from "../repository/core/registry.ts";
import { type Arrivals, expectedChecks } from "./core/tools.ts";

/**
 * 推奨するツールの動きを読む材料（docs/design/console.md の「推奨するツール」）。直近の PR に限るのは、check_results を
 * リポジトリだけで引くと過ぎた PR のチェックを全部読むのと、外したツールの昔の記録で「動作中」と読まないため
 */
const RECENT_PULLS = 20;

export const RECENT_CTE = `WITH recent AS (
  SELECT asked.value AS repository, p.pr FROM json_each(?1) asked
  CROSS JOIN pull_requests p ON p.repository = asked.value AND p.pr IN (
    SELECT pr FROM pull_requests WHERE repository = asked.value ORDER BY pr DESC LIMIT ${RECENT_PULLS}))`;

/** 記録の綴り。手で足した台帳の行（別名 r）とは、大文字と小文字が違うことがある（watchedRepositories） */
export const RECORDED = `COALESCE((SELECT s.repository FROM issue_snapshots s WHERE lower(s.repository) = lower(r.repository)
  ORDER BY s.read_at DESC LIMIT 1), r.repository) AS recorded`;

type Env = { DB: D1Database };
type Asked = { recorded: string; settings: string };
export type Tooling = { naming: Naming; seen: Arrivals };

const rowsOf = async <T>(env: Env, query: string, ...values: string[]): Promise<T[]> =>
  (
    await env.DB.prepare(`${RECENT_CTE} ${query}`)
      .bind(...values)
      .all<T>()
  ).results;

/**
 * リポジトリ（記録の綴り）ごとの、名前の設定と届いたもの。設定は、本体の Worker の環境の値（base）に台帳の行を重ねる
 * （src/repository/core/registry.ts の repositoryEnv と同じ順）
 */
export async function toolingOf(
  env: Env,
  rows: readonly Asked[],
  base: Readonly<Record<string, string>>,
): Promise<Map<string, Tooling>> {
  const namings = new Map(
    rows.map((row) => {
      const vars = { ...base, ...parseSettings(row.settings).settings };
      return [row.recorded, parseNaming(vars).naming];
    }),
  );
  const asked = JSON.stringify([...namings.keys()]);
  const names = JSON.stringify([...new Set([...namings.values()].flatMap(expectedChecks))]);
  const [pulls, checks, reviews] = await Promise.all([
    rowsOf<{ repository: string; n: number }>(
      env,
      "SELECT repository, COUNT(*) AS n FROM recent GROUP BY repository",
      asked,
    ),
    rowsOf<{ repository: string; name: string; appSlug: string | null; at: number | null }>(
      env,
      `SELECT r.repository, c.name, c.app_slug AS appSlug, MAX(c.completed_at) AS at
       FROM recent r CROSS JOIN check_results c ON c.repository = r.repository AND c.pr = r.pr
       WHERE c.name IN (SELECT value FROM json_each(?2)) GROUP BY r.repository, c.name, c.app_slug`,
      asked,
      names,
    ),
    rowsOf<{ repository: string; reviewer: string }>(
      env,
      `SELECT DISTINCT r.repository, v.reviewer
       FROM recent r CROSS JOIN reviews v ON v.repository = r.repository AND v.pr = r.pr
       WHERE v.reviewer IS NOT NULL`,
      asked,
    ),
  ]);
  return new Map(
    [...namings].map(([repository, naming]) => {
      const mine = (row: { repository: string }): boolean => row.repository === repository;
      const seen: Arrivals = {
        pulls: pulls.find(mine)?.n ?? 0,
        checks: checks.filter(mine),
        reviewers: reviews.filter(mine).map((r) => r.reviewer),
      };
      return [repository, { naming, seen }];
    }),
  );
}
