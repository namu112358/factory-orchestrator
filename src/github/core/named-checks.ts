import { isBodyCheck, isCiCheck, isGateCheck, type Naming } from "../../repository/core/naming.ts";
import { awaitsSummary, type Check, combine, latest, stateOf } from "./check-state.ts";
import type { CheckRun } from "./schema.ts";

/** 設定の名前と門のチェック */
export const ciRunsOf = (runs: CheckRun[], naming: Naming): CheckRun[] =>
  latest(runs.filter((r) => isCiCheck(r.name, naming) || isGateCheck(r.name, r.app.slug)));

export const othersHold = (runs: CheckRun[], naming: Naming): boolean =>
  ciRunsOf(runs, naming).every((r) => stateOf(r) !== "failure" || isBodyCheck(r.name));

export const namesWhole = (runs: CheckRun[], naming: Naming): boolean =>
  naming.ciChecks.every((name) => runs.some((r) => r.name === name));

/**
 * 後から付くチェック（`needs` のあるジョブなど）を待たずに Ready にしないよう、設定の名前がそろうまでは、付いたものがすべて
 * 通っていても none と読む。pending にすると、CI が起動しない衝突した PR を needsConflictRead が見つけられない
 */
export function ciOf(runs: CheckRun[], naming: Naming): Check {
  if (naming.ciChecks.some((name) => awaitsSummary(runs, name))) {
    return { state: "pending", completedAt: null };
  }
  const ci = combine(ciRunsOf(runs, naming));
  if (ci.state !== "success") return ci;
  return namesWhole(runs, naming) ? ci : { state: "none", completedAt: null };
}

/**
 * 衝突した PR では、Socket の門が neutral で終わったまま動かない（まだと読む）ことがあるので、門を待っているだけなら、門を除いて見る
 */
export function ciMissingOf(runs: CheckRun[], named: Check, naming: Naming): boolean {
  if (named.state !== "pending") return named.state === "none";
  const withoutGates = runs.filter((r) => !isGateCheck(r.name, r.app.slug));
  return ciOf(withoutGates, naming).state === "none";
}
