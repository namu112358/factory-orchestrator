import { readsCheck } from "../../github/core/observe.ts";
import type { CheckFact, PrFact } from "../../github/core/pulls.ts";
import type { Naming } from "../../repository/core/naming.ts";

/**
 * 受け口が記録を D1 に直に書き、オーケストレーターへ渡さないチェックか。見直しが読まないチェック（readsCheck が false）の完了は、オーケストレーターでは
 * 記録を積むだけで見直さないのに、1 件でオーケストレーターの SQLite に 10 行書く（Workers Free の 1 日の書き込みの上限のため）。
 * forwardAll（INGEST_FORWARD_ALL_CHECKS）なら全部渡す。渡さないと、オーケストレーターの配送の重複の見分けと、PR の版を最初に見た時刻
 * （pr_revisions.first_seen_at）の材料から外れる（版は PR の出来事と読むチェックでも決まる）
 */
export function writesCheckDirectly(
  fact: PrFact | null,
  naming: Naming,
  forwardAll: boolean,
): fact is CheckFact {
  return fact?.kind === "check" && !forwardAll && !readsCheck(fact, naming);
}
