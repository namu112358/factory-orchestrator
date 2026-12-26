import pullLedger from "../../queries/pull-ledger.sql?raw";
import { type LedgerPull, summaryOf } from "./core/results.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";

const DAYS = 30;

type Flags = "reverted" | "caused_fix" | "settled";
type Row = Omit<LedgerPull, Flags> & Record<Flags, number> & { repository: string };

/**
 * PR の結果（docs/design/console.md）。数え方が人の問い合わせとずれないように、queries/pull-ledger.sql をそのまま包む
 */
export async function showResults(
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> {
  const mine = `lower(r.repository) LIKE ?2 AND ${visible("r.repository", { id: "?3", account: "?1" })}`;
  const bound = [account, `${account}/%`, who.view] as const;
  const [listed, ledger] = await Promise.all([
    env.DB.prepare(`SELECT r.repository, r.mode FROM repositories r WHERE ${mine} ORDER BY 1`)
      .bind(...bound)
      .all<{ repository: string; mode: string }>(),
    env.DB.prepare(
      `SELECT l.repository, l.pr, l.issue, unixepoch(l.merged_at_utc) * 1000 AS merged_at, l.driver,
         l.job, l.risk, l.effort, l.cost_usd, l.missing_runs, l.fix_runs, l.reverted, l.caused_fix, l.settled
       FROM (${pullLedger}) AS l
       WHERE l.merged_at_utc >= datetime(?4 / 1000, 'unixepoch')
         AND lower(l.repository) IN (SELECT lower(r.repository) FROM repositories r WHERE ${mine})
       ORDER BY l.merged_at_utc DESC, l.pr DESC`,
    )
      .bind(...bound, now - DAYS * 24 * 60 * 60 * 1000)
      .all<Row>(),
  ]);
  // 手で足した台帳の行と記録とで、大文字と小文字が違うことがある
  const rows = Map.groupBy(ledger.results, (row) => row.repository.toLowerCase());
  const repositories = listed.results.map(({ repository, mode }) => {
    const pulls = (rows.get(repository.toLowerCase()) ?? []).map(
      ({ reverted, caused_fix, settled, ...row }): LedgerPull => ({
        ...row,
        reverted: reverted === 1,
        caused_fix: caused_fix === 1,
        settled: settled === 1,
      }),
    );
    const summary = { auto: summaryOf(pulls, "auto"), other: summaryOf(pulls, "other") };
    return { repository, mode, summary, pulls };
  });
  return { status: 200, body: { days: DAYS, repositories } };
}
