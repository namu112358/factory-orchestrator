/** 担当者が決まるまで、起動を待たせる（docs/design/routines.md の「回の持ち主の決め方」） */
import type { OwnerStore } from "../dispatch/owner-store.ts";
import type { Observed } from "../github/core/observe.ts";
import type { Planned } from "./core/plan-ledger.ts";
import type { PlanHost } from "./plan-host.ts";
import type { OwnerHold, PlanSql } from "./plan-store.ts";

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

/** 起動する仕事があるのに待たせたときだけ、理由を残す */
export function noteOwnerHold(sql: PlanSql, p: Planned, hold: OwnerHold | null): void {
  const waits = p.job !== null && !p.actions.some((a) => a.type === "fire");
  sql.exec("UPDATE plan_issues SET owner_hold = ? WHERE issue = ?", waits ? hold : null, p.issue);
}
