import type { PullLedger } from "../github/pull-ledger.ts";
import type { PlanHost } from "./plan-host.ts";

/**
 * 見直しが読まないチェックが終わってから見直すまで。1 つの commit に何十件も付くので、ほかの合図より長くまとめる
 */
const DRAFT_CHECK_DELAY_MS = 60_000;

type Engine = {
  signal(issue: number, cause: string, urgent: boolean, now: number, at: number): void;
};

/**
 * 見直しが読まないチェックが終わった PR が、台帳で draft なら、急がない見直しに積む（積んだら true）。もっと早い見直しが待って
 * いれば書かない（チェックの数だけ書き込みを増やさない。期限の目覚ましは、生存の知らせで延びるので数えない）
 */
export function signalDraftCheck(host: PlanHost, engine: Engine, pr: number, now: number): boolean {
  const pulls: PullLedger = host.pulls();
  const target = pulls.draftTarget(pr, host.naming().prAuthor);
  if (target === null) return false;
  const due = now + DRAFT_CHECK_DELAY_MS;
  const sooner = host.sql.exec(
    `SELECT 1 FROM plan_pending
     WHERE issue = ? AND taken = 0 AND due_at <= ? AND cause != 'deadline'`,
    target,
    due,
  );
  if (sooner.toArray().length > 0) return false;
  engine.signal(target, "draft-check", false, now, due);
  return true;
}
