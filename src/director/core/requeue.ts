/**
 * マージの列（Mergify）から外れたが、頭の commit は合格の AI が作った PR を、土台の取り込み（update-branch）で列に戻すかを決める
 * （Issue #460）。外れた PR は、頭の commit が替わるまで Mergify が列に入れ直さない。直しの回は直すものが無いと push しない
 * ので、オーケストレーターが 1 つの PR に 1 回だけ取り込みを頼む。取り込めない・取り込んでも戻らないときは、人待ち（reopened）にする。
 * 列のテストで落ちた（queueFailed）ときは、取り込みの後は今の直しの流れ（直しの回・上限・人待ち）に任せる。
 * 門のチェックが付かないまま GATE_MISSING_MS が過ぎた PR（列に入る前に止まる）も、同じ 1 回の取り込みで頭を替える
 * （Issue #878）。こちらの人待ちは gate-missing（チェックが遅れて付いたら解けるように、理由を分ける）。
 */
import { GATE_MISSING_MS, REQUEUE_HOLD_MS } from "../../flow/core/rules.ts";
import type { Phase } from "../../flow/core/types.ts";
import type { ObservedPull } from "../../github/core/observe.ts";

/** オーケストレーターが取り込みを頼んだ PR と、そのときの頭の commit と時刻（Worker の時計） */
export type Requested = { pr: number; sha: string; at: number };

type StuckReason = "reopened" | "gate-missing";

/** 台帳に書くこと（plan.ts の PlanAction の一部と同じ形） */
type RequeueAction =
  | { type: "update-branch"; issue: number; pr: number; sha: string }
  | {
      type: "wait";
      issue: number;
      reason: StuckReason;
      labelWritten: false;
      run: null;
      sha: string;
    };

/**
 * plan が導いた状態に替えるもの。取り込みを頼む・頼んだ取り込みで頭が替わるのを待つ（どちらもレビュー待ち。直しは起動しない）・
 * 戻す手が無いので人待ち
 */
export type RequeueStep =
  | {
      phase: "review-wait" | "human-wait";
      wait: StuckReason | null;
      nextAt: number | null;
      ledger: RequeueAction[];
    }
  /** plan が導いたままにし、この時刻に見直す（門のチェックを待つ間） */
  | { wakeAt: number };

/** 決めるのに使う台帳と、plan が導いた状態（plan.ts の型を読まない。循環させない） */
export type RequeueInput = {
  issue: number;
  phase: Phase;
  /** plan がこの見直しで台帳に書くこと（人待ちを解いた見直しでは、同じ見直しで人待ちに戻さない） */
  actions: readonly { type: string }[];
  runs: readonly { job: string; end: string | null; madePr: number | null; requestedAt: number }[];
  waits: readonly { reason: string; run: number | null; sha: string | null; since: number }[];
  closedAt: number | null;
  updateRequested?: Requested | null;
};

/** PR の事実で決まる、AI の回が動いていない状態 */
const PULL_PHASES: ReadonlySet<Phase> = new Set(["approve-wait", "fix-wait", "review-wait"]);

const passing = (pull: ObservedPull): boolean =>
  pull.ci.state === "success" &&
  pull.review.state === "success" &&
  pull.changesRequestedAt === null &&
  !pull.conflict &&
  !pull.conflictPending;

/** AI の回が作った PR か（最後に PR を作った回が、別の PR に結ばれていない） */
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

/** 戻す手が無い。落ちた題なら今の直しの流れに任せ、ほかは人待ち（同じ頭で人が解いたものは出し直さない） */
function stuck(input: RequeueInput, pull: ObservedPull): RequeueStep | null {
  if (pull.queueFailed || input.actions.some((a) => a.type === "unwait")) return null;
  const reason: StuckReason = pull.queueLeft ? "reopened" : "gate-missing";
  const opened = input.closedAt ?? Number.NEGATIVE_INFINITY;
  const told = input.waits.some(
    (w) => w.since > opened && w.reason === reason && w.run === null && w.sha === pull.headSha,
  );
  if (told) return null;
  const wait: RequeueAction = {
    type: "wait",
    issue: input.issue,
    reason,
    labelWritten: false,
    run: null,
    sha: pull.headSha,
  };
  return { phase: "human-wait", wait: reason, nextAt: null, ledger: [wait] };
}

/**
 * 門のチェックが欠けたままになる時刻。CI とレビューの最後に終わった時刻（GitHub の時計）から数える。欠けていなければ null
 */
export function gateMissingDue(pull: ObservedPull): number | null {
  if ((pull.gateMissing?.length ?? 0) === 0) return null;
  const done = [pull.ci.completedAt, pull.review.completedAt].filter((t) => t !== null);
  return done.length === 0 ? null : Math.max(...done) + GATE_MISSING_MS;
}

const openReady = (pull: ObservedPull | null): pull is ObservedPull =>
  pull !== null && pull.state === "open" && !pull.draft;

/** null は plan が導いたままにする。時刻は引数で受ける */
export function requeueStep(
  input: RequeueInput,
  pull: ObservedPull | null,
  now: number,
): RequeueStep | null {
  if (!openReady(pull) || !PULL_PHASES.has(input.phase) || !passing(pull)) return null;
  const due = pull.queueLeft ? now : gateMissingDue(pull);
  if (due === null || !ownPull(input, pull)) return null;
  return now < due ? { wakeAt: due } : requeue(input, pull, now);
}

/** 取り込みを 1 回だけ頼み、頭が替わるのを待つ。頼んだ後も動かない・取り込むものが無いときは人待ち */
function requeue(input: RequeueInput, pull: ObservedPull, now: number): RequeueStep | null {
  const requested = input.updateRequested ?? null;
  if (requested !== null && requested.pr === pull.number) {
    const until = requested.at + REQUEUE_HOLD_MS;
    if (requested.sha !== pull.headSha || now >= until) return stuck(input, pull);
    return { phase: "review-wait", wait: null, nextAt: until, ledger: [] };
  }
  if (!pull.behind) return stuck(input, pull);
  const update: RequeueAction = {
    type: "update-branch",
    issue: input.issue,
    pr: pull.number,
    sha: pull.headSha,
  };
  return { phase: "review-wait", wait: null, nextAt: now + REQUEUE_HOLD_MS, ledger: [update] };
}

/** オーケストレーターの表に持つ形（`pr:sha:at`） */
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
