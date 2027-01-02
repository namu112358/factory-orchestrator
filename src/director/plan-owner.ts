/** 担当者が決まるまで、起動を待たせる（docs/design/routines.md の「回の持ち主の決め方」） */
import type { HandoffStoreHost, OwnerStore } from "../dispatch/owner-store.ts";
import type { Observed } from "../github/core/observe.ts";
import { runningAt } from "./core/live-run.ts";
import type { Planned } from "./core/plan-ledger.ts";
import type { PlanHost } from "./plan-host.ts";
import { type GateRow, issueRow, loadLedger, type OwnerHold, type PlanSql } from "./plan-store.ts";

/** 会話で進めた PR の担当者は pull-assignee が入れるので、待たせない */
export function ownerHoldOf(
  host: PlanHost,
  issue: number,
  { pull, assignees }: Observed,
  now: number,
): OwnerHold | null {
  if (host.shadow() || pull?.attended !== undefined) return null;
  const owners: OwnerStore = host.owners();
  if (owners.unassigned(issue, assignees)) return "unassigned";
  return owners.handoffs.until(issue, now) === null ? null : "handoff";
}

/**
 * 待ち始めた時刻と、枠を持っていないか（担当者が入った後も、起動するまでは待ちの番のままなので、枠を取り直す）。枠を使わない
 * レビュー待ちは、PR の next:human で止めていたものだけ（core/held-pull.ts）で、外した後の出し直しは枠を取り直す
 */
export function waitOf(head: GateRow, hold: OwnerHold | null, now: number) {
  const waiting = head.turn === "waiting";
  const parked = head.phase === "review-wait" && head.passed === 1;
  const slotless = waiting || parked || hold === "unassigned";
  return { waitingSince: (waiting ? head.waiting_since : null) ?? now, slotless };
}

/** 起動する仕事があるのに待たせたときだけ、理由を残す */
export function noteOwnerHold(sql: PlanSql, p: Planned, hold: OwnerHold | null): void {
  const waits = p.job !== null && !p.actions.some((a) => a.type === "fire");
  sql.exec("UPDATE plan_issues SET owner_hold = ? WHERE issue = ?", waits ? hold : null, p.issue);
}

/** 触るファイルの重なりか、担当者が空なので止めた待ちか（枠の空きを取り合わない） */
export const heldWait = (r: GateRow): boolean =>
  r.turn === "waiting" && (r.overlap_with !== null || r.owner_hold === "unassigned");

/** AFK の間、衝突を直さずに置いた PR の Issue か（置かなければ、衝突した PR は Approve 待ちにならない） */
export function holdsConflict(sql: PlanSql, issue: number): boolean {
  const row = issueRow(sql, issue);
  return row?.phase === "approve-wait" && row.conflict_sha !== null;
}

/** 衝突を置いた PR か、戻った後に入れる順番に数える PR か。issue は、会話で進めた PR ではその番号（担当者が離れている人に替わると、順番から抜け、次の 1 本に移る） */
const heldOrInOrder = (sql: PlanSql, issue: number): boolean =>
  holdsConflict(sql, issue) ||
  sql
    .exec("SELECT 1 FROM pulls WHERE afk_since IS NOT NULL AND COALESCE(issue, pr) = ?", issue)
    .toArray().length > 0;

/** 見直しの途中か（前の姿を読んだ後かもしれない） */
export const reviewing = (sql: PlanSql, issue: number): boolean =>
  sql.exec("SELECT 1 FROM plan_pending WHERE issue = ? AND taken = 1", issue).toArray().length > 0;

/** AFK の間、衝突を直さずに置いた会話の PR かもしれないか（置いても Approve 待ちにならないので、衝突しているかで見る） */
export const mayHoldAttended = (sql: PlanSql, pr: number): boolean =>
  (issueRow(sql, pr)?.conflict_sha ?? null) !== null || reviewing(sql, pr);

/** 担当者を待たせているか、担当者を読んだ後かもしれない見直しの途中か */
const awaitsOwnerOf = (sql: PlanSql, issue: number): boolean =>
  issueRow(sql, issue)?.owner_hold === "unassigned" || reviewing(sql, issue);

/** 担当者が入ると答えが替わりうる待ちか。重なりで止めた待ちは、担当者で AFK が効くか（相手を待つか）が替わる */
const turnsOnOwner = (sql: PlanSql, issue: number): boolean =>
  awaitsOwnerOf(sql, issue) || (issueRow(sql, issue)?.overlap_with ?? null) !== null;

/** 回の持ち主の台帳に渡す、回が動いているかと、担当者の付け替えが済んだ・担当者が入ったときの見直しの合図（engine は後から作られるので、呼ぶたびに引く） */
export const ownerSignals = (
  sql: PlanSql,
  engine: () => {
    signal(issue: number, cause: string, urgent: boolean, now: number, at: number): void;
  },
): Pick<HandoffStoreHost, "review" | "assigned" | "running"> => ({
  running: (issue, now) => runningAt(loadLedger(sql, issue).runs, now),
  review: (issue, now) => engine().signal(issue, "handoff", true, now, now),
  // 担当者で答えが替わりうる待ちと、衝突を置いた PR か順番に数える PR の Issue だけにする（ほかも見直すと、見立ての付く前の Issue を拾う）
  assigned: ({ issue, assignees, now }) => {
    const waits = assignees.length > 0 && turnsOnOwner(sql, issue);
    if (waits || heldOrInOrder(sql, issue)) engine().signal(issue, "assigned", true, now, now);
  },
});
