/** リファインメントの 2 つの列と、自動で拾う 1 日の上限（docs/design/routines.md・director.md。Issue #613） */
import type { Limits } from "../dispatch/core/ports.ts";
import { refineLimitsOf } from "../dispatch/ports.ts";
import type { Job, RefineLane, Turn } from "../flow/core/types.ts";
import { nextAutoPickDayAt } from "./core/auto-pick.ts";
import { selectToStart } from "./core/gate.ts";
import { gateWork, type Plan } from "./core/plan.ts";
import type { PlanHost } from "./plan-host.ts";
import { autoPicksToday, countAutoPick, type IssueRow, type PlanSql } from "./plan-store.ts";
import { gateInputs } from "./plan-views.ts";

/** リファインメントの 2 つの列と実装の枠を分けて数える */
export function planLimits(host: Pick<PlanHost, "limits" | "env">): Limits {
  return { ...host.limits(), refinePerOwner: refineLimitsOf(host.env()) };
}

export const refineSlot = (x: { phase: string | null; job: Job | null }) =>
  gateWork(x) === "refine";

/**
 * 動いているリファインメントは、起動したときの列で数え続ける（途中でラベルが変わっても、もう一方の列の上限を超えさせない）
 */
export function laneKept(head: IssueRow, p: Plan, turn: Turn): RefineLane {
  const running = [head, { ...p, turn }].every((x) => x.turn === "ai" && refineSlot(x));
  return (running ? head.refine_lane : null) ?? p.lane;
}

/** 自動で拾う 1 日の上限に届いていれば、日が替わる時刻（人が頼んだものは数えず、止めない） */
export function autoPickHold(
  sql: PlanSql,
  { auto }: Pick<Plan, "auto">,
  limit: number | null,
  now: number,
): number | null {
  return auto && limit !== null && autoPicksToday(sql, now) >= limit
    ? nextAutoPickDayAt(now)
    : null;
}

/** 自動で拾ったものを起動したときだけ数える（待ちは数えない） */
export function noteAutoPick(sql: PlanSql, { auto, actions }: Plan, now: number): void {
  if (auto && actions.some((a) => a.type === "fire")) countAutoPick(sql, now);
}

/** 控えの順で、今の空きに入るリファインメントの待ち */
function refinesToStart(sql: PlanSql, host: PlanHost, now: number): number[] {
  // Issue の番号は 1 からなので、0 を渡して、除く Issue を無しにする
  const { others, owners } = gateInputs(sql, host, 0, now);
  const refining = new Set(others.filter((s) => s.work === "refine").map((s) => s.issue));
  return selectToStart(others, owners, planLimits(host)).filter((n) => refining.has(n));
}

/**
 * 枠が空いたときに見直す待ち。リファインメントは、空きに入るものだけにする（自動で拾うと、開いた Issue のほとんどが待ちに入り、
 * 全部を見直すと、GitHub の読みの上限を使い切るため）
 */
export function waitersToWake(sql: PlanSql, host: PlanHost, issue: number, now: number): number[] {
  const rest = sql
    .exec<{ issue: number; phase: string | null; job: Job | null }>(
      "SELECT issue, phase, job FROM plan_issues WHERE turn = 'waiting' AND issue != ?",
      issue,
    )
    .toArray()
    .filter((r) => !refineSlot(r));
  return [...rest.map((r) => r.issue), ...refinesToStart(sql, host, now)];
}

/** 空きに入るはずのリファインメントが、起動せずに待ちを抜けたら（閉じた・人の番になった）、次の待ちを見直す */
export function refineSuccessors(
  sql: PlanSql,
  host: PlanHost,
  { head, turn }: { head: IssueRow; turn: Turn },
  now: number,
): number[] {
  const waited = head.turn === "waiting" && refineSlot(head);
  return waited && !["waiting", "ai"].includes(turn) ? refinesToStart(sql, host, now) : [];
}
