import pullLedger from "../../queries/pull-ledger.sql?raw";
import type { LedgerPull } from "./core/results.ts";
import type { PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";

type Flags = "reverted" | "caused_fix" | "settled";
type Row = Omit<LedgerPull, Flags> & Record<Flags, number> & { repository: string };

/** その人が見てよい、このアカウントの台帳のリポジトリ。?1 はアカウント・?2 はその前方一致・?3 は控えの ID */
export const MINE = `lower(r.repository) LIKE ?2 AND ${visible("r.repository", { id: "?3", account: "?1" })}`;
export const mineOf = (who: Session, account: string) =>
  [account, `${account}/%`, who.view] as const;

/** since の後にマージした PR。数え方が人の問い合わせとずれないように、queries/pull-ledger.sql をそのまま包む */
export async function readLedger(
  env: PortsEnv,
  who: Session,
  account: string,
  since: number,
): Promise<(LedgerPull & { repository: string })[]> {
  const { results } = await env.DB.prepare(
    `SELECT l.repository, l.pr, l.issue, unixepoch(l.merged_at_utc) * 1000 AS merged_at, l.driver,
       l.job, l.risk, l.effort, l.cost_usd, l.tokens, l.cached_tokens, l.missing_runs, l.fix_runs, l.reverted, l.caused_fix, l.settled
     FROM (${pullLedger}) AS l
     WHERE l.merged_at_utc >= datetime(?4 / 1000, 'unixepoch')
       AND lower(l.repository) IN (SELECT lower(r.repository) FROM repositories r WHERE ${MINE})
     ORDER BY l.merged_at_utc DESC, l.pr DESC`,
  )
    .bind(...mineOf(who, account), since)
    .all<Row>();
  return results.map(({ reverted, caused_fix, settled, ...row }) => ({
    ...row,
    reverted: reverted === 1,
    caused_fix: caused_fix === 1,
    settled: settled === 1,
  }));
}
