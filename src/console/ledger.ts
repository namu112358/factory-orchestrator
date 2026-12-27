import pullLedger from "../../queries/pull-ledger.sql?raw";
import type { PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";

/** マージした PR の作られ方と、その後（列の読み方は queries/pull-ledger.sql） */
type LedgerPull = {
  repository: string;
  pr: number;
  driver: "auto" | "other";
  job: string | null;
  reverted: number;
  caused_fix: number;
};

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
): Promise<LedgerPull[]> {
  const { results } = await env.DB.prepare(
    `SELECT l.repository, l.pr, l.driver, l.job, l.reverted, l.caused_fix
     FROM (${pullLedger}) AS l
     WHERE l.merged_at_utc >= datetime(?4 / 1000, 'unixepoch')
       AND lower(l.repository) IN (SELECT lower(r.repository) FROM repositories r WHERE ${MINE})`,
  )
    .bind(...mineOf(who, account), since)
    .all<LedgerPull>();
  return results;
}
