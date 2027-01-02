/**
 * マージの列（Mergify）から外れたが、頭の commit は合格の AI が作った PR を、土台の取り込み（update-branch）で列に戻すかを決める
 * （Issue #460）。外れた PR は、頭の commit が替わるまで Mergify が列に入れ直さない。直しの回は直すものが無いと push しない
 * ので、オーケストレーターが 1 つの PR に 1 回だけ取り込みを頼む。取り込めない・取り込んでも戻らないときは、人待ち（reopened）にする。
 * 列のテストで落ちた（queueFailed）ときは、取り込みの後は今の直しの流れ（直しの回・上限・人待ち）に任せる。その頭に頼む直しが
 * 無ければ、直しの流れも動かないので、人待ち（reopened）にする（Issue #1521）。
 * 門のチェックが付かないまま GATE_MISSING_MS が過ぎた PR（列に入る前に止まる）は、付くまで間隔を延ばしながら頭を替え続ける
 * （Issue #878）。App の側の障害は、いつか直るのを待つしかなく、数回で打ち切ると、直った後も止まったままになるため。
 * 門のチェックが欠けている間は Ready にしないので、動かし直しは draft でもする。
 */
import {
  GATE_MISSING_MS,
  GATE_RETRY_MAX_MS,
  GATE_RETRY_TELL,
  REQUEUE_HOLD_MS,
} from "../../flow/core/rules.ts";
import type { Phase } from "../../flow/core/types.ts";
import { gatesMissing, type ObservedPull } from "../../github/core/observe.ts";
import { countsAsTold, type Release } from "./end-wait.ts";
import { heldOpen } from "./pull-state.ts";
import { type FixRun, queueStuck } from "./reassess.ts";

/**
 * オーケストレーターが取り込みを頼んだ PR と、そのときの頭の commit と時刻（Worker の時計）。tries は、門のチェックが付かずに頭を替えた回数
 * （列から外れたときの取り込みは数えない。門がそろったら 0 に戻し、at も 0 にする: 頭が替わるのをもう待たない）
 */
export type Requested = { pr: number; sha: string; at: number; tries: number };

/** retry は門のチェックの動かし直し。empty は、取り込むものが無いので、空の commit で頭を替える */
type BranchUpdate = {
  type: "update-branch";
  issue: number;
  pr: number;
  sha: string;
  retry?: { tries: number; nextAt: number; empty: boolean };
};

/** 欠けていた門のチェックがそろったので、動かし直しの数を 0 に戻す */
type GatesSettled = { type: "gates-settled"; issue: number };

/** 台帳の updateRequested を変えるもの */
export type RequeueWrite = BranchUpdate | GatesSettled;

/** 人待ちを解いた見直しでは立て直せないので、次の見直しまで空ける長さ */
export const UNWAIT_GAP_MS = 60_000;

type StuckReason = "reopened" | "gate-missing";

/** 台帳に書くこと（plan.ts の PlanAction の一部と同じ形） */
type RequeueAction =
  | BranchUpdate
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
type RequeueStep =
  | {
      phase: "review-wait" | "human-wait";
      wait: StuckReason | null;
      nextAt: number | null;
      ledger: RequeueAction[];
    }
  /** plan が導いたままにし、この時刻に見直す（門のチェックを待つ間） */
  | { wakeAt: number }
  /** plan が導いたままにし、台帳にだけ書く */
  | { settled: GatesSettled };

/** 決めるのに使う台帳と、plan が導いた状態（plan.ts の型を読まない。循環させない） */
type RequeueInput = {
  issue: number;
  phase: Phase;
  wait: string | null;
  /** plan がこの見直しで台帳に書くこと（人待ちを解いた見直しでは、同じ見直しで人待ちに戻さない） */
  actions: readonly { type: string; run?: number | null }[];
  runs: readonly (FixRun & { run: number; madePr: number | null; requestedAt: number })[];
  waits: readonly (Release & {
    reason: string;
    run: number | null;
    sha: string | null;
    since: number;
  })[];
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

/** 最後に閉じた後の回だけ（開き直しは、新しい仕事のまとまり） */
const openedRuns = (input: Pick<RequeueInput, "runs" | "closedAt">): RequeueInput["runs"] =>
  input.runs.filter((r) => r.requestedAt > (input.closedAt ?? Number.NEGATIVE_INFINITY));

/**
 * 動いている回があるか。終わりを知らせずに落ちた rereview の行は開いたまま残るので、数えない（live-run.ts の liveRun と同じ）。
 * この見直しで終えた回も数えない（数えると、次に見直す時刻を決めないまま待つ）
 */
function working(input: RequeueInput): boolean {
  const ended = new Set(input.actions.filter((a) => a.type === "end-run").map((a) => a.run));
  return openedRuns(input).some((r) => r.end === null && r.job !== "rereview" && !ended.has(r.run));
}

/** PR を作った回。作り直すと決めた見直しの回も入る */
const makers = (runs: RequeueInput["runs"]): RequeueInput["runs"] =>
  runs.filter((r) => (r.job === "implement" || r.job === "reassess") && r.end === "pr-created");

/**
 * 最後に PR を作った回に結ばれた PR か。ownPull と違い、結ばれた記録が無ければ false（回が PR を作らずに終わった後に、人と進める
 * セッションが同じ名前のブランチで開いた PR を、AI の回のものと読まない）
 */
export const madeByAi = (ledger: Pick<RequeueInput, "runs" | "closedAt">, pr: number): boolean =>
  makers(openedRuns(ledger)).at(-1)?.madePr === pr;

/** AI の回が作った PR か（最後に PR を作った回が、別の PR に結ばれていない） */
function ownPull(input: RequeueInput, pull: ObservedPull): boolean {
  const runs = openedRuns(input);
  if (!runs.some((r) => r.job === "implement") || working(input)) return false;
  const made = makers(runs);
  const bound = made.at(-1)?.madePr ?? null;
  if (bound !== null) return bound === pull.number;
  // ほかの回に結ばれた PR は、最後の回の PR ではない（current-pull.ts と同じ。違えると、人待ちを出しては解くのをくり返す）
  return !made.some((r) => r.madePr === pull.number);
}

const waitAction = (
  input: RequeueInput,
  pull: ObservedPull,
  reason: StuckReason,
): RequeueAction => ({
  type: "wait",
  issue: input.issue,
  reason,
  labelWritten: false,
  run: null,
  sha: pull.headSha,
});

/**
 * この頭の人待ち（reopened）を、もう知らせた。列のテストで落ちたときは、その後に直しを頼んでいれば数えない
 * （時間切れの人待ちの後に直しの回まで進んで、また打つ手が無くなった。数えると、黙って止まる）
 */
function toldOnHead(input: RequeueInput, pull: ObservedPull): boolean {
  const fixes = openedRuns(input).filter((r) => r.job === "fix" || r.job === "reassess");
  const onHead = fixes.filter((r) => r.pr === pull.number && r.sha === pull.headSha);
  const asked = pull.queueFailed ? onHead.map((r) => r.requestedAt) : [];
  const from = Math.max(input.closedAt ?? Number.NEGATIVE_INFINITY, ...asked);
  return input.waits
    .filter((w) => w.since > from && w.reason === "reopened" && countsAsTold(w))
    .some((w) => w.run === null && w.sha === pull.headSha);
}

/** レビュー待ちの期限が、この見直しで切れた（起動が続けて期限切れになった expired は、run を持つ） */
const expiring = (input: RequeueInput): boolean =>
  input.wait === "expired" && input.actions.some((a) => a.type === "wait" && a.run === null);

/** 戻す手が無い。落ちた題で、頼む直しがあれば今の直しの流れに任せ、ほかは人待ち（同じ頭で人が解いたものは出し直さない） */
function stuck(input: RequeueInput, pull: ObservedPull, now: number): RequeueStep | null {
  if (pull.queueFailed && !queueStuck(openedRuns(input), pull)) return null;
  if (toldOnHead(input, pull)) return null;
  if (input.actions.some((a) => a.type === "unwait")) {
    // 人待ちを解いた見直しでは立て直さない。外の番の期限まで黙って待たないように、すぐ次の見直しで決め直す
    const nextAt = now + UNWAIT_GAP_MS;
    const waiting = input.phase === "review-wait";
    return waiting ? { phase: "review-wait", wait: null, nextAt, ledger: [] } : null;
  }
  const ledger = [waitAction(input, pull, "reopened")];
  return { phase: "human-wait", wait: "reopened", nextAt: null, ledger };
}

/**
 * 門のチェックが欠けたままになる時刻。CI とレビューの最後に終わった時刻（GitHub の時計）から数える。欠けていなければ null
 */
export function gateMissingDue(pull: ObservedPull): number | null {
  if (!gatesMissing(pull)) return null;
  const done = [pull.ci.completedAt, pull.review.completedAt].filter((t) => t !== null);
  return done.length === 0 ? null : Math.max(...done) + GATE_MISSING_MS;
}

const failedDraft = (pull: ObservedPull): boolean => pull.draft && pull.queueFailed;

/** draft は、列から外れた扱いをしない。列のテストで落ちた draft は、直しの流れに任せる。next:human の付いた PR の頭は替えない */
const movable = (pull: ObservedPull | null): pull is ObservedPull =>
  pull?.state === "open" && !heldOpen(pull) && !failedDraft(pull);

/** 門のチェックを待つ人待ちの間も、動かし直しは続ける */
const gateWaiting = (input: RequeueInput): boolean =>
  input.phase === "human-wait" && input.wait === "gate-missing";

/**
 * 列のテストで落ちて頼む直しも無いなら、起動の確認を頼む expired より、ブランチの更新を頼む reopened を先にする
 */
const expiredStuck = (input: RequeueInput, pull: ObservedPull): boolean =>
  expiring(input) && queueStuck(openedRuns(input), pull);

const steppable = (input: RequeueInput, pull: ObservedPull): boolean =>
  PULL_PHASES.has(input.phase) || gateWaiting(input) || expiredStuck(input, pull);

/** 頭の commit を替えて進めてよい、合格の AI が作った PR か */
function requeueable(input: RequeueInput, pull: ObservedPull | null): pull is ObservedPull {
  if (!movable(pull) || !passing(pull)) return false;
  return ownPull(input, pull) && steppable(input, pull);
}

/** null は plan が導いたままにする。時刻は引数で受ける */
export function requeueStep(
  input: RequeueInput,
  pull: ObservedPull | null,
  now: number,
): RequeueStep | null {
  if (!requeueable(input, pull)) return null;
  if (pull.draft || !pull.queueLeft)
    return gatesMissing(pull) ? retryGates(input, pull, now) : settle(input, pull);
  return gateWaiting(input) ? null : requeue(input, pull, now);
}

/** この PR を、門のチェックのために最後に動かし直した記録 */
function lastRetry(input: RequeueInput, pull: ObservedPull): Requested | null {
  const requested = input.updateRequested ?? null;
  return requested?.pr === pull.number && requested.tries > 0 ? requested : null;
}

const settle = (input: RequeueInput, pull: ObservedPull): RequeueStep | null =>
  lastRetry(input, pull) === null
    ? null
    : { settled: { type: "gates-settled", issue: input.issue } };

/** tries 回めの動かし直しから、次の動かし直しまでの間隔 */
export const gateRetryMs = (tries: number): number =>
  Math.min(GATE_MISSING_MS * 2 ** tries, GATE_RETRY_MAX_MS);

/**
 * 動かし直さない PR（会話で進めたもの）で、欠けた門のチェックを人に知らせる時刻。動かし直す PR が知らせる回と同じ長さだけ待つ
 */
export function gateTellDue(pull: ObservedPull): number | null {
  const due = gateMissingDue(pull);
  if (due === null) return null;
  const waits = Array.from({ length: GATE_RETRY_TELL }, (_, i) => gateRetryMs(i + 1));
  return waits.reduce((at, ms) => at + ms, due);
}

/** 欠けた門のチェックが付くまで、間隔を倍に延ばしながら（上限つき）頭を替え続ける */
function retryGates(input: RequeueInput, pull: ObservedPull, now: number): RequeueStep | null {
  const last = lastRetry(input, pull);
  const missingDue = gateMissingDue(pull);
  if (missingDue === null) return null;
  const due = last === null ? missingDue : Math.max(missingDue, last.at + gateRetryMs(last.tries));
  if (now >= due) return retryNow(input, pull, { tries: (last?.tries ?? 0) + 1, now });
  return replacing(input, pull, now) ?? { wakeAt: due };
}

/** 頼んだばかりで、頭がまだ替わっていない */
function replacing(input: RequeueInput, pull: ObservedPull, now: number): RequeueStep | null {
  const last = lastRetry(input, pull);
  if (last?.sha !== pull.headSha || gateWaiting(input)) return null;
  const nextAt = last.at + REQUEUE_HOLD_MS;
  return now < nextAt ? { phase: "review-wait", wait: null, nextAt, ledger: [] } : null;
}

/** GATE_RETRY_TELL 回で付かなければ、その次の動かし直しと一緒に、人にも 1 回知らせる */
function retryNow(
  input: RequeueInput,
  pull: ObservedPull,
  { tries, now }: { tries: number; now: number },
): RequeueStep {
  const nextAt = now + gateRetryMs(tries);
  const update: BranchUpdate = {
    type: "update-branch",
    issue: input.issue,
    pr: pull.number,
    sha: pull.headSha,
    // 前の頼みで頭が替わらなかった（取り込みを断られた）なら、取り込みに頼らない
    retry: { tries, nextAt, empty: !pull.behind || lastRetry(input, pull)?.sha === pull.headSha },
  };
  if (gateWaiting(input)) {
    return { phase: "human-wait", wait: "gate-missing", nextAt, ledger: [update] };
  }
  if (tries === GATE_RETRY_TELL + 1) {
    // 人待ちを解いた見直しでは立て直せない。知らせは 1 回きりなので、飛ばさずに次の見直しへ回す
    if (input.actions.some((a) => a.type === "unwait")) return { wakeAt: now + UNWAIT_GAP_MS };
    const ledger = [update, waitAction(input, pull, "gate-missing")];
    return { phase: "human-wait", wait: "gate-missing", nextAt, ledger };
  }
  return { phase: "review-wait", wait: null, nextAt: now + REQUEUE_HOLD_MS, ledger: [update] };
}

export const isRequeueWrite = (a: { type: string }): a is RequeueWrite =>
  a.type === "update-branch" || a.type === "gates-settled";

/** 門のチェックのために頭を替える頼みか（draft でも書いてよい） */
export const forGates = (a: BranchUpdate): boolean => a.retry !== undefined;

/** 取り込むものが無く、空の commit で頭を替える頼みか */
export const pushesEmpty = (a: BranchUpdate): boolean => a.retry?.empty === true;

/** 動きを台帳に書いた後の、頼んだ記録 */
export function requestedAfter(
  before: Requested | null | undefined,
  a: RequeueWrite,
  now: number,
): Requested | null {
  if (a.type === "gates-settled") return before ? { ...before, tries: 0, at: 0 } : null;
  return { pr: a.pr, sha: a.sha, at: now, tries: a.retry?.tries ?? 0 };
}

/** 頼んだ取り込みで頭が替わるのを待つ時刻。もう待たないなら null */
function heldUntil(input: RequeueInput, pull: ObservedPull, requested: Requested): number | null {
  if (requested.sha !== pull.headSha) return null;
  // 門のチェックの動かし直しで頼んだものは、直しも無ければ待たない。遅れて頭が替わっても、人待ちは自動で解ける
  if (requested.tries > 0 && queueStuck(openedRuns(input), pull)) return null;
  return requested.at + REQUEUE_HOLD_MS;
}

/** 取り込みを 1 回だけ頼み、頭が替わるのを待つ。頼んだ後も動かない・取り込むものが無いときは人待ち */
function requeue(input: RequeueInput, pull: ObservedPull, now: number): RequeueStep | null {
  const requested = input.updateRequested ?? null;
  if (requested?.pr === pull.number) {
    const until = heldUntil(input, pull, requested);
    if (until === null || now >= until) return stuck(input, pull, now);
    return { phase: "review-wait", wait: null, nextAt: until, ledger: [] };
  }
  if (!pull.behind) return stuck(input, pull, now);
  const update: BranchUpdate = {
    type: "update-branch",
    issue: input.issue,
    pr: pull.number,
    sha: pull.headSha,
  };
  return { phase: "review-wait", wait: null, nextAt: now + REQUEUE_HOLD_MS, ledger: [update] };
}

/** オーケストレーターの表に持つ形（`pr:sha:at:tries`。前の版は tries を持たない） */
export function encodeRequested(r: Requested | null | undefined): string | null {
  return r ? `${r.pr}:${r.sha}:${r.at}:${r.tries}` : null;
}

export function parseRequested(raw: string | null): Requested | null {
  const m = /^(?<pr>\d+):(?<sha>[0-9a-f]+):(?<at>\d+)(?::(?<tries>\d+))?$/u.exec(raw ?? "");
  if (m?.groups?.["sha"] === undefined) return null;
  return {
    pr: Number(m.groups["pr"]),
    sha: m.groups["sha"],
    at: Number(m.groups["at"]),
    tries: Number(m.groups["tries"] ?? 0),
  };
}
