import type { PullLedger } from "../github/pull-ledger.ts";
import type { PlanHost } from "./plan-host.ts";
import { holdsConflict, mayHoldAttended, reviewing } from "./plan-owner.ts";

/**
 * 設定に無いチェックが終わってから見直すまで。1 つの commit に何十件も付くので、ほかの合図より長くまとめる
 */
const DRAFT_CHECK_DELAY_MS = 60_000;

/** 急がない見直しが、読みの残りのために後に回る長さの上限（枠が戻るのも、任意の上限の次の時間帯も、1 時間以内。core/read-hold.ts） */
const MAX_HOLD_MS = 60 * 60_000;

/**
 * 終わったチェックの PR か、終わった commit status の commit（出来事に PR の番号が無い）。approved: この App の merge-approval が
 * 通った PR（AFK の間に衝突を置いた PR と、Approve 待ちの印のある PR だけを見直す。もう Approve を待たないので、直しに戻し、印を外す）
 */
export type DraftSignal = number | { sha: string } | { approved: number };

type Engine = {
  signal(issue: number, cause: string, urgent: boolean, now: number, at: number): void;
};

/**
 * 設定に無いチェックが終わった PR が、台帳で開いていれば、急がない見直しに積む（積んだら true）。もっと早い見直しが待って
 * いれば書かない（チェックの数だけ書き込みを増やさない。期限の目覚ましは、生存の知らせで延びるので数えない）
 */
function signalPull(host: PlanHost, engine: Engine, pr: number, now: number): boolean {
  const pulls: PullLedger = host.pulls();
  const target = pulls.checkTarget(pr, host.naming().prAuthor);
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

function targetsOf(host: PlanHost, on: DraftSignal): readonly number[] {
  const pulls: PullLedger = host.pulls();
  if (typeof on === "number") return [on];
  if ("sha" in on) return pulls.openPullsAt(on.sha);
  const target = pulls.checkTarget(on.approved, host.naming().prAuthor);
  if (target === null) return [];
  // 会話で進めた PR は、台帳の番号が PR の番号。初めて置く見直しの途中なら、待ちの答えを読んだ後かもしれない
  const held =
    target === on.approved
      ? mayHoldAttended(host.sql, target)
      : holdsConflict(host.sql, target) || reviewing(host.sql, target);
  return held || pulls.awaitMark(on.approved) !== null ? [on.approved] : [];
}

/** 1 つでも見直しに積んだら true */
export function signalDraftCheck(
  host: PlanHost,
  engine: Engine,
  on: DraftSignal,
  now: number,
): boolean {
  return targetsOf(host, on).filter((pr) => signalPull(host, engine, pr, now)).length > 0;
}
