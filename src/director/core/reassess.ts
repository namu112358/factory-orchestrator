import { CONFLICT_FIX_GAP_MS, MAX_FIXES, MAX_REASSESS } from "../../flow/core/rules.ts";
import type { Job, RunEnd } from "../../flow/core/types.ts";
import type { UnansweredFindings } from "../../github/core/findings.ts";
import type { ObservedPull } from "../../github/core/observe.ts";
import { type Failing, failingOf, noLongerPassing } from "./pull-state.ts";

/** conflictOnly が無いのは、理由の印を残さない前の版の回（今までどおり数える） */
export type FixRun = {
  job: Job;
  pr: number | null;
  sha: string | null;
  end: RunEnd | null;
  bodyOnly?: boolean;
  conflictOnly?: boolean;
  recalled?: boolean;
};

/** PR を作る回（実装と、作り直すと決めた見直し） */
export const makesPull = (r: { job: Job }): boolean =>
  r.job === "implement" || r.job === "reassess";

/**
 * 頼まなかったのと同じに扱う終わり方（起動できなかった・期限が切れた回は、直しを終えていないので、原因を直した人が人待ちを
 * 解いたら、同じ頭でも頼み直す。解くまでは、plan.ts の「4.」と「6.」が人待ちか出し直しに決めるので、重ねて頼まない）
 */
const NOT_ASKED: ReadonlySet<RunEnd | null> = new Set([
  "stopped",
  "fire-mismatch",
  "fire-failed",
  "expired",
]);

/** 見直しの回のうち、決めて終えたもの（続けて直した・作り直した）の数。Issue ごと（PR をまたぐ） */
const decided = (runs: readonly FixRun[]): number =>
  runs.filter((r) => r.job === "reassess" && (r.end === "fixed" || r.end === "pr-created")).length;

/** 起こし直した回数。宛先違いで断られた回と引き上げた回は、着手していないので数えない（人が解いてからも動かなければ、もう一度起こす） */
export const rereviewed = (onHead: readonly FixRun[]): number =>
  onHead.filter((r) => r.job === "rereview" && r.end !== "fire-mismatch" && r.recalled !== true)
    .length;

/** この PR に頼んだ回 */
const askedOn = <R extends FixRun>(runs: readonly R[], pr: number): R[] =>
  runs.filter((r) => r.pr === pr && !NOT_ASKED.has(r.end));

/** 土台との衝突だけを理由に頼んだ回 */
const isConflictFix = (r: FixRun): boolean => r.conflictOnly === true;

/** 同じ頭に重ねて頼まない回か。答えを待って止まった回は除く（人が答えるまでは、plan.ts の「4.」と「6.」が人待ちに決める） */
const holdsHead = (r: FixRun): boolean =>
  (r.job === "fix" || r.job === "reassess") && r.end !== "blocked";

/** 直しの上限の後に、見直しも頼めない（会話で進めた PR は、作り直しを頼まない） */
const reassessSpent = (runs: readonly FixRun[], attended: boolean): boolean =>
  attended || decided(runs) >= MAX_REASSESS;

/**
 * 同じ頭に頼んだ回 r を、今落ちているもの（failing）をもう頼んだと数えるか。違う理由で頼んだ回が頭を替えずに終わると、数えれば
 * 外の番の期限まで止まる。どの理由も、次の回にその印が付くので、同じ頭でくり返さない。
 * 衝突: 前の版の回は理由が分からないので数える。ほか: 題と本文のチェックだけを理由に頼んだ回（bodyOnly）は、人が上限を解いて
 * 頼んだ後（counted が MAX_FIXES を超えた後）なら数える（同じ頭では人待ちを出し直さないので、数えないと、人に聞かずに上限を
 * さらに超える）
 */
function covers(r: FixRun, failing: Failing, counted: number): boolean {
  if (failing === "conflict") return r.conflictOnly ?? r.bodyOnly !== true;
  if (isConflictFix(r)) return false;
  return !(failing === "other" && r.bodyOnly === true && counted <= MAX_FIXES);
}

/**
 * 落ちているもの（failing）のある PR に、次に頼む仕事。null: 落ちていない・この頭にもう頼んだ。limit: 直しも見直しも上限で、
 * 人待ち fix-limit にする（人が同じ頭で解いた後は、job の直しを頼む）。
 * 終わり方が NOT_ASKED の回は、頼んだことにも直しの回数にも数えない（人が解いたら、同じ頭でも直しを頼み直す）。
 * blocked で止まった直しと見直しは、頼んだことに数えない（人が答えたら、同じ頭で続ける）。直しの回数には数える。
 * attended（会話で進めた PR）は作り直しを頼まず、直しの上限で人待ちにする。
 * 土台との衝突だけを理由に頼んだ回（conflictOnly）は、直しの回数に数えない。衝突だけなら、上限の後も直しを頼む（間は
 * conflictRestUntil が空ける）
 */
function fixNext(
  runs: readonly FixRun[],
  failing: Failing | null,
  pull: { number: number; headSha: string; attended?: unknown },
): { job: "fix" | "reassess"; limit: boolean } | null {
  if (failing === null) return null;
  const { number: pr, headSha: head } = pull;
  const attended = pull.attended !== undefined;
  const onPull = askedOn(runs, pr);
  const counted = onPull.filter((r) => r.job === "fix" && !isConflictFix(r)).length;
  const onHead = onPull.filter((r) => r.sha === head && holdsHead(r));
  if (onHead.some((r) => covers(r, failing, counted))) return null;
  const fixable = failing === "conflict" || counted < MAX_FIXES;
  const limit = !fixable && reassessSpent(runs, attended);
  return { job: fixable || limit ? "fix" : "reassess", limit };
}

/**
 * 衝突だけの PR に、次の直しを頼んでよくなる時刻。待たなくてよければ null。blocked で止まった直しを同じ頭で続けるのは、
 * 人が答えた後だけで、新しい衝突ではないので待たない
 */
function conflictRestUntil(
  runs: readonly (FixRun & { requestedAt: number })[],
  pull: ObservedPull,
  now: number,
): number | null {
  if (failingOf(pull) !== "conflict") return null;
  const resumed = (r: FixRun): boolean => r.end === "blocked" && r.sha === pull.headSha;
  const asked = askedOn(runs, pull.number).filter((r) => isConflictFix(r) && !resumed(r));
  const until = Math.max(...asked.map((r) => r.requestedAt)) + CONFLICT_FIX_GAP_MS;
  return now < until ? until : null;
}

/**
 * 直しの待ち。頼むものが無ければ null。衝突の直しの間を空けている間は、仕事を持たせず（関門の待ちにも枠にも数えない）、
 * 見直す時刻だけを返す
 */
export function fixWait(
  runs: readonly (FixRun & { requestedAt: number })[],
  pull: ObservedPull,
  now: number,
): { limit: boolean; wait: { job: Job } | { nextAt: number } } | null {
  const next = fixNext(runs, failingOf(pull), pull);
  if (next === null) return null;
  const nextAt = conflictRestUntil(runs, pull, now);
  return { limit: next.limit, wait: nextAt === null ? { job: next.job } : { nextAt } };
}

/** 列のテストで落ちただけ（ほかは合格か、流れている途中）で、この頭に次に頼む直しが無い */
export function queueStuck(runs: readonly FixRun[], pull: ObservedPull | null): boolean {
  if (pull?.queueFailed !== true || noLongerPassing({ ...pull, queueFailed: false })) return false;
  return fixNext(runs, failingOf(pull), pull) === null;
}

/** 回に残した印から読む、頼んだ理由。ほかの理由と、前の版の回は null */
function reasonOf(r: FixRun | undefined): Exclude<Failing, "other"> | null {
  if (r?.bodyOnly === true) return "body";
  return r?.conflictOnly === true ? "conflict" : null;
}

/** 理由の印を残す仕事 */
const marksReason = (job: Job): boolean => job === "fix" || job === "reassess";

/** 起動する回に残す、頼んだ理由の印。何も落ちていない出し直しは、前の回の印を継ぐ */
export function reasonMark(
  job: Job,
  runs: readonly FixRun[],
  pull: ObservedPull | null,
): { bodyOnly?: true; conflictOnly?: true } {
  if (pull === null || !marksReason(job)) return {};
  const reason = failingOf(pull) ?? reasonOf(runs.findLast((r) => r.job !== "rereview"));
  if (reason === "body") return { bodyOnly: true };
  // 見直しの回は、衝突だけを理由には頼まない（出し直しの間に衝突だけになっても、衝突の直しに数えない）
  return job === "fix" && reason === "conflict" ? { conflictOnly: true } : {};
}

/** 起動する回に残す、頼んだ時点の返信の無い指摘の ID。不明と、読まなかったときは残さない（0 件と混ぜない） */
export function findingsMark(
  job: Job,
  pull: ObservedPull | null,
): { findings?: UnansweredFindings["ids"] } {
  const ids = marksReason(job) ? pull?.findings?.ids : undefined;
  return ids === undefined ? {} : { findings: ids };
}
