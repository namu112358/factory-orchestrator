import { countsInDraft } from "../github/core/draft-check.ts";
import { readsCheck } from "../github/core/observe.ts";
import type { PrFact } from "../github/core/pulls.ts";
import { namingOf } from "../repository/naming.ts";
import { directorOf } from "../repository/scope.ts";

/**
 * 見直しが読まないチェックの完了を、draft の PR の見直しの合図としてだけ渡す（draft かは、オーケストレーターが台帳で見る）。
 * 渡せなくても受け口は落とさない（毎時の突き合わせが拾う）
 */
export async function signalDraftCheck(
  env: Env,
  fact: PrFact | null,
  delivery: string,
): Promise<void> {
  if (fact?.kind !== "check" || fact.pr === null) return;
  const naming = namingOf(env);
  if (readsCheck(fact, naming) || !countsInDraft(fact, naming)) return;
  const director = directorOf(env);
  try {
    await director.draftCheck(fact.pr);
  } catch (error) {
    console.error("draft の PR のチェックの完了を渡せませんでした", delivery, fact.pr, error);
  }
}
