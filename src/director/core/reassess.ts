import { MAX_FIXES, MAX_REASSESS } from "../../flow/core/rules.ts";
import type { Job, RunEnd } from "../../flow/core/types.ts";
import type { ObservedPull } from "../../github/core/observe.ts";
import { type Failing, failingOf, noLongerPassing } from "./pull-state.ts";

export type FixRun = {
  job: Job;
  pr: number | null;
  sha: string | null;
  end: RunEnd | null;
  bodyOnly?: boolean;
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

/**
 * 落ちているもの（failing）のある PR に、次に頼む仕事。null: 落ちていない・この頭にもう頼んだ。limit: 直しも見直しも上限で、
 * 人待ち fix-limit にする（人が同じ頭で解いた後は、job の直しを頼む）。
 * 終わり方が NOT_ASKED の回は、頼んだことにも直しの回数にも数えない（人が解いたら、同じ頭でも直しを頼み直す）。
 * 見直しが blocked で止まった頭は、頼んだことに数えない（人が答えたら、同じ頭で見直しを続ける）。
 * attended（会話で進めた PR）は作り直しを頼まず、直しの上限で人待ちにする。blocked で止まった直しは、人が答えたら同じ頭で続ける。
 * 題と本文のチェックだけを理由に頼んだ回（bodyOnly）は、頭を替えずに終わるので、ほかが落ちたら頼んだことに数えない（次の回には印が
 * 付かないので、くり返さない）。人が上限を解いて頼んだ回（counted が MAX_FIXES を超えた後）は数える（同じ頭では人待ちを
 * 出し直さないので、数えないと、人に聞かずに上限をさらに超える）
 */
export function fixNext(
  runs: readonly FixRun[],
  failing: Failing | null,
  pull: { number: number; headSha: string; attended?: unknown },
): { job: "fix" | "reassess"; limit: boolean } | null {
  if (failing === null) return null;
  const { number: pr, headSha: head } = pull;
  const attended = pull.attended !== undefined;
  const onPull = runs.filter((r) => r.pr === pr && !NOT_ASKED.has(r.end));
  const fixes = onPull.filter((r) => r.job === "fix");
  const asked = [
    ...fixes.filter((r) => !attended || r.end !== "blocked"),
    ...onPull.filter((r) => r.job === "reassess" && r.end !== "blocked"),
  ];
  const counted = fixes.length;
  const exempt = failing === "other" && counted <= MAX_FIXES;
  if (asked.some((r) => r.sha === head && !(exempt && r.bodyOnly === true))) return null;
  const fixable = counted < MAX_FIXES;
  const limit = !fixable && (attended || decided(runs) >= MAX_REASSESS);
  return { job: fixable || limit ? "fix" : "reassess", limit };
}

/** 列のテストで落ちただけ（ほかは合格か、流れている途中）で、この頭に次に頼む直しが無い */
export function queueStuck(runs: readonly FixRun[], pull: ObservedPull | null): boolean {
  if (pull?.queueFailed !== true || noLongerPassing({ ...pull, queueFailed: false })) return false;
  return fixNext(runs, failingOf(pull), pull) === null;
}

/** 題と本文のチェックだけを理由に頼む回に付ける印。何も落ちていない出し直しは、前の回の印を継ぐ */
export function bodyMark(
  job: Job,
  runs: readonly FixRun[],
  pull: ObservedPull | null,
): { bodyOnly?: true } {
  if (pull === null || (job !== "fix" && job !== "reassess")) return {};
  const failing = failingOf(pull);
  const inherited = runs.findLast((r) => r.job !== "rereview")?.bodyOnly === true;
  const marked = failing === null ? inherited : failing === "body";
  return marked ? { bodyOnly: true } : {};
}
