import { conclusionOf } from "../../repository/core/naming.ts";
import { type CheckRun, present } from "./schema.ts";

/** 頭の commit の、CI のまとめかレビューの合否。failure は failure・timed_out。none はチェックが無い */
export type CheckState =
  | "success"
  | "failure"
  | "pending"
  | "cancelled"
  | "action_required"
  | "none";

/** completedAt は、いちばん新しく終わったチェックの時刻 */
export type Check = { state: CheckState; completedAt: number | null };

/** neutral・skipped・stale は、通ったとも落ちたとも読まない（ここに無い結論は、まだ） */
const STATE_OF_CONCLUSION: ReadonlyMap<string | null, CheckState> = new Map([
  ["success", "success"],
  ["failure", "failure"],
  ["timed_out", "failure"],
  ["cancelled", "cancelled"],
  ["action_required", "action_required"],
]);

export function stateOf(run: CheckRun): CheckState {
  if (run.status !== "completed") return "pending";
  return STATE_OF_CONCLUSION.get(conclusionOf(run)) ?? "pending";
}

/** 強い順（まとめは、含まれるいちばん強いもの） */
const ORDER: readonly CheckState[] = [
  "failure",
  "cancelled",
  "action_required",
  "pending",
  "success",
];

export function combine(runs: CheckRun[]): Check {
  if (runs.length === 0) return { state: "none", completedAt: null };
  const states = new Set(runs.map(stateOf));
  const state = ORDER.find((s) => states.has(s)) ?? "pending";
  const done = runs.map((r) => r.completed_at).filter(present);
  return { state, completedAt: done.length === 0 ? null : Math.max(...done) };
}
