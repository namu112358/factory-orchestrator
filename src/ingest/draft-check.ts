import { APPROVAL_CHECK_NAME } from "../flow/core/rules.ts";
import { settledStatusSha } from "../github/core/commit-status.ts";
import { countsInDraft } from "../github/core/draft-check.ts";
import { readsCheck } from "../github/core/observe.ts";
import type { CheckFact, PrFact } from "../github/core/pulls.ts";
import type { Naming } from "../repository/core/naming.ts";
import { namingOf } from "../repository/naming.ts";
import { directorOf } from "../repository/scope.ts";
import type { OpenedEvent } from "./event-records.ts";

/** この App の merge-approval が通ったか */
const approves = (fact: CheckFact): boolean =>
  fact.name === APPROVAL_CHECK_NAME && fact.conclusion === "success";

/** そのチェックの完了で渡す合図。見直しに関わらないチェックなら null */
function draftSignalOf(fact: CheckFact, pr: number, naming: Naming) {
  if (readsCheck(fact, naming)) return null;
  if (countsInDraft(fact, naming)) return pr;
  return approves(fact) ? { approved: pr } : null;
}

/**
 * 設定に無いチェックの完了と、この App の merge-approval が通ったことを、開いている PR の見直しの合図としてだけ渡す（開いているかは、
 * オーケストレーターが台帳で見る）。
 * 渡せなくても受け口は落とさない（毎時の突き合わせが拾う）
 */
export async function signalDraftCheck(
  env: Env,
  fact: PrFact | null,
  delivery: string,
): Promise<void> {
  if (fact?.kind !== "check" || fact.pr === null) return;
  const signal = draftSignalOf(fact, fact.pr, namingOf(env));
  if (signal === null) return;
  try {
    await directorOf(env).draftCheck(signal);
  } catch (error) {
    console.error("PR のチェックの完了を渡せませんでした", delivery, fact.pr, error);
  }
}

/** commit status が終わった出来事を、開いている PR の見直しの合図としてだけ渡す。渡せないときの扱いは signalDraftCheck と同じ */
export async function signalDraftStatus({
  env,
  event,
  payload,
  delivery,
}: OpenedEvent): Promise<void> {
  const sha = settledStatusSha(event, payload);
  if (sha === null) return;
  const director = directorOf(env);
  try {
    await director.draftCheck({ sha });
  } catch (error) {
    console.error("PR の commit status を渡せませんでした", delivery, sha, error);
  }
}
