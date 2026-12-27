/** リファインメントの 2 つの列と、自動で拾う 1 日の上限（docs/design/routines.md・director.md。Issue #613） */
import type { Limits } from "../dispatch/core/ports.ts";
import { refineLimitsOf } from "../dispatch/ports.ts";
import { urgentRank } from "../flow/core/triage.ts";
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

const LIMITS_KEY = "plan.limits";

const grown = (before: number | null, after: number | null): boolean =>
  before !== null && (after === null || after > before);

/**
 * 前に見たときより、枠の上限が増えたか。オーケストレーターは出来事の間に作り直されるので、前の値は控えに残す。
 * 初めて見たときは、増えたとしない
 */
export function limitsRaised(kv: SyncKvStorage, now: Limits): boolean {
  const before = kv.get<Limits>(LIMITS_KEY);
  if (JSON.stringify(before) === JSON.stringify(now)) return false;
  kv.put(LIMITS_KEY, now);
  if (before === undefined) return false;
  const lanes = ["priority", "scope"] as const;
  return [
    grown(before.perOwner, now.perOwner),
    grown(before.total, now.total),
    ...lanes.map((lane) =>
      grown(before.refinePerOwner?.[lane] ?? null, now.refinePerOwner?.[lane] ?? null),
    ),
  ].some(Boolean);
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

/** 自動で拾う 1 日の上限に届いていれば、日が替わる時刻（人が頼んだものは数えず、止めない。急がせたものも止めない） */
export function autoPickHold(
  sql: PlanSql,
  { auto, rank }: Pick<Plan, "auto" | "rank">,
  limit: number | null,
  now: number,
): number | null {
  if (!auto || urgentRank(rank)) return null;
  return limit !== null && autoPicksToday(sql, now) >= limit ? nextAutoPickDayAt(now) : null;
}

/** 自動で拾ったものを起動したときだけ数える（待ちは数えない） */
export function noteAutoPick(sql: PlanSql, { auto, actions }: Plan, now: number): void {
  if (auto && actions.some((a) => a.type === "fire")) countAutoPick(sql, now);
}

/**
 * 控えの順で、列の空きに入るリファインメントの待ち。起動の口の残りが少なくて待たせるものも入れる（見直しが、口が空く時刻の
 * 合図を積むため）。全体の上限も見ない（見直しの関門が確かめる）
 */
function refinesToStart(sql: PlanSql, host: PlanHost): number[] {
  // Issue の番号は 1 からなので、0 を渡して、除く Issue を無しにする
  const { others, owners } = gateInputs(sql, host, 0, null);
  const states = others.filter((s) => s.turn !== "waiting" || s.work === "refine");
  return selectToStart(states, owners, { ...planLimits(host), total: null });
}

/**
 * 枠が空いたときに見直す待ち。リファインメントは、空きに入るものだけにする（自動で拾うと、開いた Issue のほとんどが待ちに入り、
 * 全部を見直すと、GitHub の読みの上限を使い切るため）
 */
export function waitersToWake(sql: PlanSql, host: PlanHost, issue: number): number[] {
  const rest = sql
    .exec<{ issue: number; phase: string | null; job: Job | null }>(
      "SELECT issue, phase, job FROM plan_issues WHERE turn = 'waiting' AND issue != ?",
      issue,
    )
    .toArray()
    .filter((r) => !refineSlot(r));
  return [...rest.map((r) => r.issue), ...refinesToStart(sql, host)];
}

/**
 * リファインメントの待ちを見直した後に、続けて見直す待ち。待ちが起動した・抜けた・列か並びの順が変わったら、残る空きに入るものを
 * 選び直す（別の人や別の列の枠、実装の枠で起動すると、元の空きが残るため）。控えのまま待つときは選び直さない（同じ待ちを
 * 起こし続けないため）
 */
export function refineSuccessors(
  sql: PlanSql,
  host: PlanHost,
  { head, p, turn }: { head: IssueRow; p: Plan; turn: Turn },
): number[] {
  if (head.turn !== "waiting" || !refineSlot(head)) return [];
  const unmoved = [
    turn === "waiting",
    refineSlot(p),
    head.refine_lane === p.lane,
    head.queue_rank === p.rank,
  ].every(Boolean);
  return unmoved ? [] : refinesToStart(sql, host);
}
