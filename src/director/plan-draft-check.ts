import type { PullLedger } from "../github/pull-ledger.ts";
import type { PlanHost } from "./plan-host.ts";

/**
 * 見直しが読まないチェックが終わってから見直すまで。1 つの commit に何十件も付くので、ほかの合図より長くまとめる
 */
const DRAFT_CHECK_DELAY_MS = 60_000;

/** 急がない見直しが、読みの残りのために後に回る長さの上限（枠が戻るのも、任意の上限の次の時間帯も、1 時間以内。core/read-hold.ts） */
const MAX_HOLD_MS = 60 * 60_000;

/** 終わったチェックの PR か、終わった commit status の commit（出来事に PR の番号が無い） */
export type DraftSignal = number | { sha: string };

type Engine = {
  signal(issue: number, cause: string, urgent: boolean, now: number, at: number): void;
};

/**
 * 見直しが読まないチェックが終わった PR が、台帳で draft なら、急がない見直しに積む（積んだら true）。もっと早い見直しが待って
 * いれば書かない（チェックの数だけ書き込みを増やさない。期限の目覚ましは、生存の知らせで延びるので数えない）
 */
function signalPull(host: PlanHost, engine: Engine, pr: number, now: number): boolean {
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
  // 合図は急ぐほうに合わさるので、期限の目覚ましの「急ぐ」を先に外す。後に回ると期限に遅れうるほど近ければ、急ぐまま残す
  host.sql.exec(
    `UPDATE plan_pending SET urgent = 0
     WHERE issue = ? AND taken = 0 AND cause = 'deadline' AND due_at >= ?`,
    target,
    due + MAX_HOLD_MS,
  );
  engine.signal(target, "draft-check", false, now, due);
  return true;
}

/** 1 つでも見直しに積んだら true */
export function signalDraftCheck(
  host: PlanHost,
  engine: Engine,
  on: DraftSignal,
  now: number,
): boolean {
  const pulls: PullLedger = host.pulls();
  const targets = typeof on === "number" ? [on] : pulls.openPullsAt(on.sha);
  return targets.filter((pr) => signalPull(host, engine, pr, now)).length > 0;
}
