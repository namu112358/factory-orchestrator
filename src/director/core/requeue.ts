/**
 * マージの列（Trunk Merge Queue）で落ちて外れたが、頭の commit は合格の係の PR に、土台を取り込む（update-branch）かを決める
 * （Issue #460）。外れた PR を Trunk は自分では列に戻さず、頭の commit が替わると .github/workflows/merge-queue.yml が出し直す。
 * 直しの回は直すものが無いと push しないので、土台より遅れていれば、係が 1 つの PR に 1 回だけ取り込みを頼む。
 * 遅れていない・取り込めない・取り込んだ後にまた落ちたときは、今の直しの流れ（直しの回・上限・人待ち）に任せる。
 */
import { REQUEUE_HOLD_MS } from "../../flow/core/rules.ts";
import type { Phase } from "../../flow/core/types.ts";
import type { ObservedPull } from "../../github/core/observe.ts";

/** 係が取り込みを頼んだ PR と、そのときの頭の commit と時刻（係の時計） */
export type Requested = { pr: number; sha: string; at: number };

/** 台帳に書くこと（plan.ts の PlanAction の一部と同じ形） */
type RequeueAction = { type: "update-branch"; issue: number; pr: number; sha: string };

/** plan が導いた状態に替えるもの。取り込みを頼む・頼んだ取り込みで頭が替わるのを待つ（どちらもレビュー待ち。直しは起動しない） */
export type RequeueStep = {
  phase: "review-wait";
  wait: null;
  nextAt: number;
  ledger: RequeueAction[];
};

/** 決めるのに使う台帳と、plan が導いた状態（plan.ts の型を読まない。循環させない） */
export type RequeueInput = {
  issue: number;
  phase: Phase;
  runs: readonly { job: string; end: string | null; madePr: number | null; requestedAt: number }[];
  closedAt: number | null;
  updateRequested?: Requested | null;
};

/** PR の事実で決まる、係の回が動いていない状態 */
const PULL_PHASES: ReadonlySet<Phase> = new Set(["approve-wait", "fix-wait", "review-wait"]);

const passing = (pull: ObservedPull): boolean =>
  pull.ci.state === "success" &&
  pull.review.state === "success" &&
  pull.changesRequestedAt === null &&
  !pull.conflict &&
  !pull.conflictPending;

/** 係の回が作った PR か（最後に PR を作った回が、別の PR に結ばれていない） */
function ownPull(input: RequeueInput, pull: ObservedPull): boolean {
  const opened = input.closedAt ?? Number.NEGATIVE_INFINITY;
  const runs = input.runs.filter((r) => r.requestedAt > opened);
  if (!runs.some((r) => r.job === "implement") || runs.some((r) => r.end === null)) return false;
  // 作り直すと決めた見直しの回も、PR を作った回
  const made = runs.findLast(
    (r) => (r.job === "implement" || r.job === "reassess") && r.end === "pr-created",
  );
  return made === undefined || made.madePr === null || made.madePr === pull.number;
}

/** null は plan が導いたままにする。時刻は引数で受ける */
export function requeueStep(
  input: RequeueInput,
  pull: ObservedPull | null,
  now: number,
): RequeueStep | null {
  if (pull === null || pull.state !== "open" || pull.draft || !pull.queueFailed) return null;
  if (!PULL_PHASES.has(input.phase) || !passing(pull) || !ownPull(input, pull)) return null;
  const requested = input.updateRequested ?? null;
  if (requested !== null && requested.pr === pull.number) {
    const until = requested.at + REQUEUE_HOLD_MS;
    if (requested.sha !== pull.headSha || now >= until) return null;
    return { phase: "review-wait", wait: null, nextAt: until, ledger: [] };
  }
  if (!pull.behind) return null;
  const update: RequeueAction = {
    type: "update-branch",
    issue: input.issue,
    pr: pull.number,
    sha: pull.headSha,
  };
  return { phase: "review-wait", wait: null, nextAt: now + REQUEUE_HOLD_MS, ledger: [update] };
}

/** 指揮の表に持つ形（`pr:sha:at`） */
export function encodeRequested(r: Requested | null | undefined): string | null {
  return r ? `${r.pr}:${r.sha}:${r.at}` : null;
}

export function parseRequested(raw: string | null): Requested | null {
  const m = /^(?<pr>\d+):(?<sha>[0-9a-f]+):(?<at>\d+)$/u.exec(raw ?? "");
  const g = m?.groups;
  return g?.["sha"] === undefined
    ? null
    : { pr: Number(g["pr"]), sha: g["sha"], at: Number(g["at"]) };
}
