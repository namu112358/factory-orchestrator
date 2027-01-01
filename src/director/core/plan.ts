import type { Limits } from "../../dispatch/core/ports.ts";
import type { Owners } from "../../dispatch/core/slot.ts";
import type { Below } from "../../dispatch/core/stack-target.ts";
/**
 * GitHub の今の姿を読んで、次にすることを決める。今の決まり（turn.ts・deadline.ts・run.ts）の隣に置き、置き換えない。
 * 純関数で、台帳（GitHub が知らないことだけ）と今の姿と今の時刻から決める。環境変数も時計も読まない。
 *
 * 決め方（上から順に、最初に当たったもの。場面ごとの枝は持たない）:
 * 1. Issue が閉じている → 終わり。台帳は、最後に閉じた後のものだけを読む。
 * 2. 進行中の回の期限が切れていれば、その回を終える。
 * 3. next:human がある → 人が進めている（動いている回は、次の生存の知らせで降ろす）。
 * 4. 人待ち: 原因が今の姿から消えたか（時刻は使わない）、人がラベルを外した（書き終えた後）か、答え待ちに人が答えたなら解く。台帳が人待ちでないのに
 *    state:needs-* があれば、人が止めたとして人待ちにする。ただし、最後に終わった回の終わり方が求める人待ちのラベル（Routine が自分で
 *    付けて止まった）なら、その理由の人待ちにする。
 * 5. 進行中の回があれば、その仕事の「中」（実装の回は、PR が開いていれば PR の事実に任せる）。
 * 6. 最後に終わった回の終わり方から、オーケストレーターが出す人待ち。期限切れが 1 回目なら出し直す。
 * 7. PR の事実（PR を開いた実装の回が、まだ終わりを知らせず生きている間は、その回に任せてレビュー待ち）。マージされて Issue が
 *    開いたまま → 仕事のまとまりを終える（Issue は閉じない）。作ったと終えた PR がまだ見えない → 外の番の期限まで待ち、過ぎたら
 *    人待ち。AI の回が無いのに開いた PR → 人が進めている。
 * 8. 次の仕事: 合図（今の姿のラベルだけ）と、最後に終わった回の仕事と終わり方。オーケストレーターがまだ回を起こしていず、
 *    自動で拾ってよい Issue（flow/core/triage.ts）は、リファインメントの待ちにする。オーケストレーターが着手した後で合図が足りなければ人待ち
 *    （足りないものを 1 回だけ知らせる）。どれも無ければ人が進めている。
 *
 * 整えか調査の回が終わった直後は、自動で 1 度だけ付けるラベル（options.adding）を、今の姿に付いたものとして決める（書き終える前の見直しでも、
 * 整えの後の待ちに進む）。
 *
 * オーケストレーターが出す人待ちは、同じ理由・回・頭の commit で人が解いたものを、出し直さない。原因がもう今の姿に無ければ出さない。
 * 同じ頭の commit に、直しを 2 度頼まない（例外は、違う理由で頼んだ回と、blocked で止まって人が答えた回。reassess.ts の covers・holdsHead）。
 * GitHub の時刻と Worker の時計は比べない（例外は、開き直した PR の見分け（pullPhase）と、Ready の後のチェックの期限（reviewWait））。
 */
import { JOB_DEF, WAIT_DEF } from "../../flow/core/flow.ts";
import { LABELS, type LabelFlags, labelFlags } from "../../flow/core/labels.ts";
import { MAX_EXPIRED, OUTSIDE_DEADLINE_MS, START_DEADLINE_MS } from "../../flow/core/rules.ts";
import { needsReview, queueRank, refineLaneOf } from "../../flow/core/triage.ts";
import {
  type IssueState,
  type Job,
  type Phase,
  type RefineLane,
  type RunEnd,
  type Turn,
  WAIT_REASONS,
  type WaitKind,
  type WaitReason,
} from "../../flow/core/types.ts";
import type { UnansweredFindings } from "../../github/core/findings.ts";
import type { Observed, ObservedPull } from "../../github/core/observe.ts";
import { readies, attendedStep, drivenByAi, handsOff } from "./attended.ts";
import { type AfkNow, conflictHold } from "./conflict-hold.ts";
import { currentPull } from "./current-pull.ts";
import { expiredTail, releasedByHuman, releasedNow, settledCause, waitOfEnd } from "./end-wait.ts";
import { gateWork, initialState, selectToStart } from "./gate.ts";
import { handover } from "./handover.ts";
import { LABEL_SINK, type Sink, type Stake, type Write, writesOf } from "./label-of.ts";
import { liveRun } from "./live-run.ts";
import {
  autoPick,
  blockedStart,
  excludedStart,
  firstWork,
  linkedPlan,
  nextWork,
  regated,
} from "./next-work.ts";
import { checksOver, green, halted, headChanged, noLongerPassing, passed } from "./pull-state.ts";
import { findingsMark, fixWait, makesPull, queueStuck, reasonMark } from "./reassess.ts";
import { type Requested, requeueStep, type RequeueWrite } from "./requeue.ts";
import { markPassed, reached, type RunPassed, settledPull } from "./run-passed.ts";
import { sinceOpened } from "./since-opened.ts";

/**
 * 台帳の回の行（時刻はどれも Worker の時計）。firedAt: `/fire` が受けた時刻。pr・sha: 頼んだときの PR と頭の commit（直しの回数を
 * 今の PR について数え、同じ頭に直しを 2 度頼まないため）。madePr: PR を作って終えた実装の回が作った PR（/done が渡さなければ、
 * その後に最初に見た開いた PR を結ぶ）。「今の PR」は、これで決める。bodyOnly: 題と本文のチェックの失敗だけを理由に頼んだ。
 * conflictOnly: 土台との衝突だけを理由に頼んだ（前の版の行には無い）。passedSince: 頼んだ後に PR が通った（run-passed.ts）。
 * findings: 直しか見直しを頼んだ時点の、返信の無い指摘の ID。空は、読んで 0 件だった。無いのは、不明・読まなかった・前の版の行
 * below: 積む相手（実装の回だけ。無ければ、既定のブランチから始める）。stackLinked: 作った PR を、積む相手の PR とスタックにつなげたか（つなぐ相手でなければ無い）
 */
export type RunRow = {
  run: number;
  job: Job;
  owner: string | null;
  pr: number | null;
  sha: string | null;
  requestedAt: number;
  firedAt: number | null;
  claimedAt: number | null;
  aliveAt: number | null;
  end: RunEnd | null;
  endedAt: number | null;
  madePr: number | null;
  bodyOnly?: boolean;
  conflictOnly?: boolean;
  passedSince?: boolean;
  findings?: UnansweredFindings["ids"];
  below?: Below;
  stackLinked?: boolean;
};

/**
 * 台帳の人待ちの行（時刻はどれも Worker の時計）。labelWrittenAt: 人が止めた・足りないもののときは入った時刻。releasedAt: 解いた行も
 * 残す。labelClearedAt: 解いた後に理由のラベルを外し終えた時刻（外し終えるまでは、残ったラベルを自動で付けたものとして読む）。
 * run・sha: 入ったときの回と PR の頭の commit（同じ原因で出し直さない・頭が替わったら解くため）。answeredAt: 答え待ちに、
 * 問いより後の人の答えのコメントが届いた時刻（plan-ledger.ts の answered。届けば、ラベルを外したのと同じに解く）。
 * unfinished: 会話で進めた PR のチェックが付かない・終わらない（Ready の後は、落ちたままも）ので入った expired（回の期限切れや衝突から
 * 来た expired と、解け方が違う）
 */
export type WaitRow = {
  reason: WaitReason;
  since: number;
  labelWrittenAt: number | null;
  releasedAt: number | null;
  labelClearedAt: number | null;
  run: number | null;
  sha: string | null;
  toldAt: number | null;
  answeredAt?: number | null;
  unfinished?: boolean;
};

/** firstSeenAt は Worker の時計 */
export type HeadRow = { pr: number; sha: string; firstSeenAt: number };

/**
 * 台帳（GitHub が知らないことだけ。通った commit・期限・PR とラベルの写しは持たない）。closedAt: オーケストレーターが Issue が閉じたのを見た
 * 最後の時刻（仕事のまとまりの区切り）。updateRequested: オーケストレーターが最後に土台の取り込みを頼んだ PR（requeue.ts）
 */
export type Ledger = {
  issue: number;
  runs: readonly RunRow[];
  waits: readonly WaitRow[];
  heads: readonly HeadRow[];
  closedAt: number | null;
  updateRequested?: Requested | null;
};

const WAIT_KIND = Object.fromEntries(WAIT_REASONS.map((r) => [r, WAIT_DEF[r].kind])) as Readonly<
  Record<WaitReason, WaitKind | null>
>;

type Now = { pull: ObservedPull | null; flags: LabelFlags; runs: readonly RunRow[] };

const signalled = (f: LabelFlags): boolean => f.refine || f.implement;

/**
 * 原因が今の姿から消えたか（flow.json の waits の unlock を述語にしたもの。時刻は使わない）。null は自動では解かない（人がラベルを
 * 外すまで待つ）
 */
const UNLOCKS: Readonly<Record<WaitReason, ((row: WaitRow, now: Now) => boolean) | null>> = {
  expired: (row, n) => (row.unfinished === true ? checksOver(n.pull) : passed(n.pull)),
  "fire-failed": (_, n) => passed(n.pull),
  "fire-mismatch": (_, n) => passed(n.pull),
  "routine-failed": (_, n) => passed(n.pull),
  "check-halted": (_, n) => passed(n.pull),
  "fix-limit": (row, n) => passed(n.pull) || headChanged(row, n.pull),
  "ready-failed": (row, n) => n.pull === null || !n.pull.draft || headChanged(row, n.pull),
  "pr-closed": (_, n) => n.pull !== null,
  missing: (_, n) => signalled(n.flags),
  "pr-missing": (_, n) => n.pull !== null,
  // 頭の commit が替わった（Mergify が列に入れ直す）・PR が開いていない・直しが要る（failed）・チェックが止まった（halted）。
  // pending では解かない: 開き直すと CI が同じ頭で走り直すので、pending で解くと、通った後に同じことをもう一度知らせる。
  // 列のテストで落ちただけで、頼む直しが無い間も解かない（解くと、人待ちを出しては解くのをくり返す）
  reopened: (row, n) =>
    headChanged(row, n.pull) || (!queueStuck(n.runs, n.pull) && noLongerPassing(n.pull)),
  // 頭が替わっただけでは解かない: 動かし直し（requeue.ts）が頭を替え続けるので、替わるたびに解くと、知らせを繰り返す
  "gate-missing": (_, n) => checksOver(n.pull, "gate"),
  // 受入条件を満たしたかは自動では分からないので、自動では解かない
  "pr-merged": null,
  answer: null,
  "answer-loop": null,
  human: null,
};

export const selfUnlocks = (reason: WaitReason): boolean => UNLOCKS[reason] !== null;

/** null はオーケストレーターがラベルを書かない理由 */
export const waitKindOf = (reason: WaitReason): WaitKind | null => WAIT_KIND[reason];

const humanReleasable = (reason: WaitReason): boolean => WAIT_DEF[reason].humanRelease;

/**
 * オーケストレーターがすること（台帳に書くものと、GitHub に書くもの）。stop-run: 動いている回を、次の生存の知らせの返事で降ろす。
 * bind-pr: /done が PR の番号を渡さなかったときに結ぶ。unwait の labelCleared: 理由のラベルがもう無い。label-cleared の since:
 * 解いた人待ちの入った時刻。Write は GitHub に書く差分（label-of.ts）
 */
export type PlanAction =
  | ({ type: "fire"; issue: number } & Pick<
      RunRow,
      "run" | "job" | "pr" | "sha" | "bodyOnly" | "conflictOnly" | "findings"
    >)
  | {
      type: "end-run";
      issue: number;
      run: number;
      end: "expired" | "fire-failed" | "stopped" | "pr-created";
      at: number;
    }
  | { type: "bind-pr"; issue: number; run: number; pr: number }
  | RunPassed
  | { type: "stop-run"; issue: number; run: number }
  | {
      type: "wait";
      issue: number;
      reason: WaitReason;
      labelWritten: boolean;
      run: number | null;
      sha: string | null;
      unfinished?: true;
    }
  | { type: "unwait"; issue: number; labelCleared: boolean }
  | { type: "label-cleared"; issue: number; since: number }
  | { type: "see-head"; issue: number; pr: number; sha: string }
  | { type: "close"; issue: number }
  | { type: "ready"; issue: number; pr: number; sha: string; review: boolean }
  | RequeueWrite
  | { type: "tell"; issue: number; missing: string[] }
  | Write;

/** job: 待ち（関門の前）で、関門を通ったら起動する仕事。nextAt: 次に見直す時刻（期限が無ければ null） */
export type Plan = {
  issue: number;
  phase: Phase;
  wait: WaitReason | null;
  job: Job | null;
  actions: PlanAction[];
  nextAt: number | null;
  /** 関門の待ちの並びの順（flow/core/triage.ts の queueRank。小さいほど先） */
  rank: number;
  /** リファインメントなら数える枠の列 */
  lane: RefineLane;
  /** 合図なしに自動で拾ったリファインメント */
  auto: boolean;
  /** 前提の Issue が開いていて着手を止めたときの、開いている前提の数。止めていなければ 0 */
  blockedBy: number;
  /** 実装しない種類（flow.json の triage の exclude）なので着手を止めた */
  excluded: boolean;
};

/**
 * room: 関門に空きがあるか（待ちなら起動する）。adding: この見直しで書き足すラベル（整えか調査の回の終わりの進め方。
 * next:implement か next:human）。付いたものとして決める
 */
export type PlanOptions = {
  room?: boolean;
  sink?: Sink;
  adding?: readonly string[];
  /** 合図の無い Issue も自動のリファインメントで拾うか（flow/core/auto-stage.ts の autoRefines）。切なら、拾った待ちも、起動する前なら外れる */
  autoRefine?: boolean;
  /** 枠を持っていない（担当者が空か、もう待ちの番）ので、出し直し・起こし直しも関門を通す */
  slotless?: boolean;
  afk?: AfkNow | null;
};

type Derived = {
  phase: Phase;
  wait: WaitReason | null;
  job: Job | null;
  /** 関門を通さずに起動する仕事（出し直し・起こし直し。枠はもう使っている。使っていなければ regated が job に移す） */
  reissue: Job | null;
  ledger: PlanAction[];
  nextAt: number | null;
  /** AI の回が作業中に書いた state:working を外すか（labelOf） */
  stake: Stake;
  /** 人の札なしに拾ったリファインメント（flow/core/triage.ts） */
  auto?: boolean;
};
type Partial_ = Partial<Derived> & { phase: Phase };
/** 人待ちを決める（書かない）。原因がもう無いか、同じ理由・回・頭で人が解いた後なら null */
type Raise = (reason: WaitReason, run: number | null, sha: string | null) => Partial_ | null;

const max = (...xs: (number | null | undefined)[]): number | null => {
  const ns = xs.filter((x): x is number => typeof x === "number");
  return ns.length === 0 ? null : Math.max(...ns);
};

const phaseOfJob = (job: Job): Phase => JOB_DEF[job].phase;

/** その種類の人待ちの理由のラベルが付いている */
const labelled = (kind: WaitKind | null, f: LabelFlags): boolean =>
  kind !== null && (kind === "answer" ? f.answer : f.help);
/** 終わり方が求める人待ちを、記録してよい（理由のラベルが付いているか、答え待ちのラベルを助けに書き替える） */
const recordable = (reason: WaitReason, looped: boolean, f: LabelFlags): boolean =>
  looped || labelled(WAIT_KIND[reason], f);

const closedPullWait = (pull: ObservedPull | null, raise: Raise): Partial_ | null =>
  pull?.state === "closed" ? raise("pr-closed", null, pull.headSha) : null;

/** 回の終わり方が求める人待ち。runs は、その回で終わる古い順の回 */
function endWait(runs: readonly RunRow[], ended: RunRow, raise: Raise): Partial_ | null {
  if (ended.end === null) return null;
  const reason = waitOfEnd(runs, ended.end);
  return reason === undefined ? null : raise(reason, ended.run, ended.sha);
}

/** pull: 今の PR。hold: AFK の間、衝突だけの PR を直さずに置く状態（置かなければ null） */
type Facts = {
  runs: readonly RunRow[];
  pull: ObservedPull | null;
  hold: Partial_ | null;
  now: number;
  raise: Raise;
};
/** work: 起こし直しを除いた回。last: その最後の回 */
type Ended = Facts & { work: readonly RunRow[]; last: RunRow | null };

/** 期限切れの回を出し直す */
function reissuePhase({ pull, now, raise }: Facts, last: RunRow): Partial_ | null {
  // AI が作った PR がもう閉じていれば、閉じた PR に向けて出し直さない。人が解いた後は「7.」へ進む
  if (pull?.state === "closed") return closedPullWait(pull, raise);
  return { phase: phaseOfJob(last.job), reissue: last.job, nextAt: now + START_DEADLINE_MS };
}

/** 「5.」の判定。進行中の回が無ければ null */
const activePhase = (active: RunRow | null, nextAt: number | null): Partial_ | null =>
  active === null ? null : { phase: phaseOfJob(active.job), nextAt };

/** 最後の回が期限切れ: 出し直すか、人待ち。続きが要らない PR は、「7.」の PR の事実で決める */
function expiredPhase(e: Ended, last: RunRow): Partial_ | null {
  if (last.end !== "expired" || settledPull(e.pull, last)) return null;
  // 一度通った後にまた落ちたときも、上限には数える（数えないと、通っては落ちる PR で、人に知らせずに起動し続ける）
  if (expiredTail(e.runs) >= MAX_EXPIRED) return e.raise("expired", last.run, last.sha);
  // 通って枠を空けた後の直しは、出し直しでなく、新しい直しとして関門を通す
  return reached(e.pull, last) ? null : reissuePhase(e, last);
}

/** 「6.」の判定。null なら「7.」へ進む */
function lastEndPhase(e: Ended): Partial_ | null {
  const lastAny = e.runs.at(-1) ?? null;
  // 起こし直しの回が問いで止まった・失敗したときも、ほかの仕事と同じに人待ちにする
  const rereview = lastAny?.job === "rereview" ? endWait(e.runs, lastAny, e.raise) : null;
  if (rereview !== null || e.last === null) return rereview;
  // AFK の間に置く PR は、期限切れの直しを出し直さず、人待ちにもしない
  const expired = e.hold === null ? expiredPhase(e, e.last) : null;
  return expired ?? endWait(e.work, e.last, e.raise);
}

/**
 * seen: 見えている PR（今の PR でなくても入る）。mine: AI の実装の回がある。holdingDue: PR を回に任せている間の期限。
 * lastMade: 最後に PR を作った回。signalled: next:implement が付いている
 */
type PullFacts = Facts & {
  issue: number;
  waits: readonly WaitRow[];
  seen: ObservedPull | null;
  mine: boolean;
  holdingDue: number | null;
  lastMade: RunRow | null;
  headSeenAt: number;
  signalled: boolean;
};

/**
 * AI の回が作った PR がマージされ、Issue が開いたまま（PR の本文が Refs など）: 起動せず、仕事のまとまりを終える。
 * next:implement が今の姿から外れたのを見てから台帳のまとまりを閉じる（外れる前に閉じると、残った合図を新しいまとまりの
 * 着手の合図と読んでしまう）。外し終えたときは、写しを書き終えたところで閉じる（plan-ledger.ts の readyCleared）。
 * 先に人待ち pr-merged に入れて人に知らせる。人が解いた後は、同じ回・頭では出し直さず、下の終わり方へ進む
 */
function mergedPhase(e: PullFacts, head: string): Partial_ {
  const waited = e.raise("pr-merged", e.lastMade?.run ?? null, head);
  if (waited) return { ...waited, stake: "merged" };
  return {
    phase: "human-driven",
    stake: "merged",
    ledger: e.signalled ? [] : [{ type: "close", issue: e.issue }],
  };
}

/**
 * 最後に PR を作った回の PR が、まだ見えない（結んだ番号の PR が無い・まだ結べる開いた PR が無い）: 外の番の期限まで待ち、
 * 過ぎたら人待ち
 */
function unseenPhase({ lastMade, now, raise }: PullFacts): Partial_ | null {
  if (typeof lastMade?.endedAt !== "number") return null;
  const due = lastMade.endedAt + OUTSIDE_DEADLINE_MS;
  if (now < due) return { phase: "review-wait", nextAt: due };
  return raise("pr-missing", lastMade.run, null);
}

/** 開いている今の PR。回に任せている間と、AFK で置く間は、検査とレビューの結果で決めない */
const openPullPhase = (e: PullFacts, pull: ObservedPull): Partial_ =>
  e.holdingDue === null
    ? (e.hold ?? pullPhase(e, pull))
    : { phase: "review-wait", nextAt: e.holdingDue };

/** 「7.」の判定。null なら「8.」へ進む */
function pullFactPhase(e: PullFacts): Partial_ | null {
  if (e.seen?.state === "open" && !e.mine) return { phase: "human-driven" };
  if (e.pull === null) return unseenPhase(e);
  if (e.pull.state === "open") return openPullPhase(e, e.pull);
  return e.pull.state === "merged"
    ? mergedPhase(e, e.pull.headSha)
    : closedPullWait(e.pull, e.raise);
}

type NextFacts = Pick<Ended, "runs" | "last" | "raise"> & {
  flags: LabelFlags;
  autoRefine: boolean;
  obs: Observed;
};

/** 「8.」の判定 */
function nextPhase({ runs, last, raise, flags, autoRefine, obs }: NextFacts): Partial_ {
  // 今の PR でなくても、見えている PR があれば、新しい Issue ではない
  const fresh = runs.length === 0 && obs.pull === null;
  const next = nextWork(flags, last, autoRefine && fresh, obs.labels);
  if (next) return fresh ? firstWork(next, obs) : next;
  const waited = last === null ? null : raise("missing", last.run, null);
  return waited ?? { phase: "human-driven" };
}

/**
 * 解いた後にまだ外し終えていない理由のラベル（clearing）は、自動で付けたものとして読む（人が止めたと読まない）。
 * 今の姿にもう無ければ、外し終えたとして記録する（写しが捨てられても、後で人が付けたラベルを自動で付けたものと読まない）
 */
function clearingLabels(issue: number, waits: readonly WaitRow[], f: LabelFlags) {
  const clearing = new Set<WaitKind | null>();
  const cleared: PlanAction[] = [];
  for (const w of waits) {
    if (w.releasedAt === null || w.labelClearedAt !== null) continue;
    if (labelled(WAIT_KIND[w.reason], f)) clearing.add(WAIT_KIND[w.reason]);
    else cleared.push({ type: "label-cleared", issue, since: w.since });
  }
  return { clearing, cleared };
}

/** stopping: 動いている回を降ろす書き込み。人待ちに決めたときにだけ足す */
type HoldFacts = Pick<PullFacts, "issue" | "runs" | "waits"> & {
  clearing: ReadonlySet<WaitKind | null>;
  view: Now;
  stopping: readonly PlanAction[];
};

/** 解いていない人待ちのまま。原因が消えたか人が解いたなら null */
function stillWaiting({ view, stopping }: HoldFacts, current: WaitRow): Partial_ | null {
  const { reason } = current;
  const causeGone = UNLOCKS[reason]?.(current, view) === true;
  if (causeGone || (humanReleasable(reason) && releasedByHuman(current, view.flags))) return null;
  return {
    phase: "human-wait",
    wait: reason,
    ledger: [...stopping],
    ...(reason === "pr-merged" ? { stake: "merged" as const } : {}),
  };
}

/**
 * 理由のラベルが、最後に終わった回の終わり方が求める人待ちのもの（Routine が自分で付けて止まった）なら、その理由の人待ち
 * として記録する（ラベルは書き終えたもの。人が外したら答えたと読んで解く）。同じ理由・回・頭で解いたものは、人が止めたと読む。
 * answer-loop は、Routine が付けた答え待ちのラベルをオーケストレーターが助けのラベルに書き替える（書き終えていないものとする）
 */
function heldByEnd({ issue, runs, waits, view }: HoldFacts): Partial_ | null {
  const ended = runs.at(-1);
  if (!ended?.end) return null;
  const { run, sha } = ended;
  const reason = waitOfEnd(runs, ended.end);
  const looped = reason === "answer-loop" && view.flags.answer;
  if (reason === undefined || !recordable(reason, looped, view.flags)) return null;
  const same = (w: WaitRow) => w.reason === reason && w.run === run && w.sha === sha;
  if (waits.some((w) => same(w) && w.releasedAt !== null)) return null;
  const labelWritten = labelled(WAIT_KIND[reason], view.flags);
  return {
    phase: "human-wait",
    wait: reason,
    ledger: [{ type: "wait", issue, reason, labelWritten, run, sha }],
  };
}

/** 台帳が人待ちでないのに、理由のラベルが付いている。付いていなければ null */
function heldPhase(h: HoldFacts): Partial_ | null {
  const { answer, help } = h.view.flags;
  const held = (answer && !h.clearing.has("answer")) || (help && !h.clearing.has("help"));
  if (!held) return null;
  const sha = h.view.pull?.headSha ?? null;
  return (
    heldByEnd(h) ?? {
      phase: "human-wait",
      wait: "human",
      ledger: [
        { type: "wait", issue: h.issue, reason: "human", labelWritten: true, run: null, sha },
        ...h.stopping,
      ],
    }
  );
}

/**
 * 閉じた Issue の後始末の書き込み。current: 解いていない人待ち。rows: このまとまりの台帳の行。頭だけの台帳（会話で進めた PR）も
 * 区切り、開き直した後に、閉じる前の時刻から期限を数えない
 */
function closing(
  { issue, stopping }: Pick<HoldFacts, "issue" | "stopping">,
  current: WaitRow | null,
  rows: readonly unknown[],
): PlanAction[] {
  const actions = [...stopping];
  if (current !== null) actions.push({ type: "unwait", issue, labelCleared: false });
  if (rows.length > 0) actions.push({ type: "close", issue });
  return actions;
}

/** 今の頭の commit を初めて見た時刻と、初めてなら足す記録。開いた今の PR が無ければ、時刻は今 */
function seeHead(o: {
  issue: number;
  openPull: ObservedPull | null;
  heads: readonly HeadRow[];
  now: number;
}): { headSeenAt: number; actions: PlanAction[] } {
  if (o.openPull === null) return { headSeenAt: o.now, actions: [] };
  const { number: pr, headSha: sha } = o.openPull;
  const seen = o.heads.find((h) => h.pr === pr && h.sha === sha);
  if (seen) return { headSeenAt: seen.firstSeenAt, actions: [] };
  return { headSeenAt: o.now, actions: [{ type: "see-head", issue: o.issue, pr, sha }] };
}

/** current: この見直しで解いた人待ち（同じ理由・回・頭では出し直さない） */
function raiser({
  issue,
  now,
  view,
  waits,
  current,
  clearing,
}: Pick<HoldFacts, "issue" | "waits" | "view" | "clearing"> & {
  now: number;
  current: WaitRow | null;
}): Raise {
  return (reason, run, sha) => {
    const row: WaitRow = {
      reason,
      since: now,
      labelWrittenAt: null,
      releasedAt: null,
      labelClearedAt: null,
      run,
      sha,
      toldAt: null,
    };
    if (UNLOCKS[reason]?.(row, view)) return null;
    if (settledCause(waits, row, current)) return null;
    const kind = WAIT_KIND[reason];
    // 理由のラベルがもう付いていれば（Routine が先に付けた）、書き終えたものとする（オーケストレーターは書かないので、書き終えた時刻が来ない）。
    // 外す途中（前の人待ちの消し残し）のラベルは、新しい人待ちの書き終えに数えない
    const labelWritten =
      reason === "missing" || (labelled(kind, view.flags) && !clearing.has(kind));
    return {
      phase: "human-wait",
      wait: reason,
      ledger: [{ type: "wait", issue, reason, labelWritten, run, sha }],
    };
  };
}

/** 「2.」の判定。rows: 回の写し（引き取るときは、handover が最後の回を書き換える）。actions: 足す書き込み */
function currentRun(o: {
  issue: number;
  rows: readonly RunRow[];
  openPull: ObservedPull | null;
  heads: readonly HeadRow[];
  now: number;
}) {
  const { issue, rows, openPull, heads, now } = o;
  const pr = openPull?.number ?? null;
  const taken = handover({ issue, run: rows.at(-1) ?? null, pr, heads, now });
  // handover が回の写しを書き換えた後に読む
  const live = liveRun({ issue, runs: rows, pullOpen: openPull !== null, now });
  const marked = markPassed({ issue, runs: live.runs, active: live.active, pull: openPull });
  const actions = [...taken.actions, ...live.actions, ...marked.actions];
  return { ...live, runs: marked.runs, holdingDue: taken.holdingDue, actions };
}

function derive(ledger: Ledger, obs: Observed, now: number, options: PlanOptions): Derived {
  const autoRefine = options.autoRefine === true;
  const issue = obs.issue;
  const acts: PlanAction[] = [];
  const result = (d: Partial_): Derived => ({
    wait: null,
    job: null,
    reissue: null,
    nextAt: null,
    stake: runs.length > 0 ? "ran" : "none",
    ...d,
    ledger: [...acts, ...(d.ledger ?? [])],
  });
  const { rows, waits, heads } = sinceOpened(ledger);
  const current = waits.findLast((w) => w.releasedAt === null) ?? null;
  const f = labelFlags(obs.labels);
  const mine = drivenByAi(rows, obs.pull);

  const made = rows.filter((r) => makesPull(r) && r.end === "pr-created");
  const lastMade = made.at(-1) ?? null;
  const { pull, actions: bound } = currentPull({ issue, made, mine, seen: obs.pull });
  acts.push(...bound);
  const openPull = pull?.state === "open" ? pull : null;

  // 2. 進行中の回の期限
  const running = currentRun({ issue, rows, openPull, heads, now });
  const { runs, active, nextAt: runNextAt, stopping, holdingDue } = running;
  acts.push(...running.actions);

  // 1. 終わり
  if (!obs.open) {
    const left = [...runs, ...waits, ...heads];
    return result({ phase: "done", ledger: closing({ issue, stopping }, current, left) });
  }
  const view: Now = { pull: openPull, flags: f, runs };
  const { headSeenAt, actions: sighted } = seeHead({ issue, openPull, heads, now });
  acts.push(...sighted);

  // 3. 人が引き取った
  if (handsOff(f, obs.pull)) return result({ phase: "human-driven", ledger: [...stopping] });

  // 4. 人待ち
  const { clearing, cleared } = clearingLabels(issue, waits, f);
  acts.push(...cleared);
  const holding: HoldFacts = { issue, runs, waits, clearing, view, stopping };
  const held = current === null ? heldPhase(holding) : stillWaiting(holding, current);
  if (held) return result(held);
  if (current !== null) {
    // 理由のラベルがもう無ければ、外し終えたとして記録する（あれば、外し終えた時刻を後で書く）
    const labelCleared = !labelled(WAIT_KIND[current.reason], f);
    acts.push({ type: "unwait", issue, labelCleared });
  }
  const raise = raiser({ issue, now, view, waits, current, clearing });

  // 6. 最後に終わった回の終わり方（止めた回は、期限切れに数えず、出し直さない。人が解いたら、合図と関門で決める）
  const work = runs.filter((r) => r.job !== "rereview");
  const last = work.at(-1) ?? null;
  const facts: Facts = { runs, pull, hold: conflictHold(openPull, options.afk), now, raise };
  // 7. PR の事実
  const pullFacts: PullFacts = {
    ...facts,
    issue,
    waits: releasedNow(waits, current, now),
    seen: obs.pull,
    mine,
    holdingDue,
    lastMade,
    headSeenAt,
    signalled: f.implement,
  };
  // 8. 次の仕事
  const next: NextFacts = { runs, last, raise, flags: f, autoRefine, obs };
  return result(
    activePhase(active, runNextAt) ??
      lastEndPhase({ ...facts, work, last }) ??
      pullFactPhase(pullFacts) ??
      nextPhase(next),
  );
}

/** 起こし直した回数。宛先違いで断られた回は、着手していないので数えない（人が解いてからも動かなければ、もう一度起こす） */
const rereviewed = (onHead: readonly RunRow[]): number =>
  onHead.filter((r) => r.job === "rereview" && r.end !== "fire-mismatch").length;

/** 検査とレビューが通った PR。開き直しただけなら、Approve を待たずに人待ち */
function approvePhase(reopened: boolean, head: string, raise: Raise): Partial_ {
  const waited = reopened ? raise("reopened", null, head) : null;
  return waited ?? { phase: "approve-wait" };
}

/** 今の頭の commit で、動かないまま OUTSIDE_DEADLINE_MS が過ぎたら、レビューを起こし直す（2 回めは人待ち） */
function reviewWait({
  runs,
  waits,
  pull,
  headSeenAt,
  now,
  raise,
}: Pick<PullFacts, "runs" | "waits" | "headSeenAt" | "now" | "raise"> & {
  pull: ObservedPull;
}): Partial_ {
  const head = pull.headSha;
  const onHead = runs.filter((r) => r.sha === head);
  const lastMove =
    max(
      headSeenAt,
      pull.checksMovedAt, // 古い頭で流れ始めたチェックを、すぐ期限切れにしない
      ...onHead.flatMap((r) => [r.requestedAt, r.claimedAt, r.endedAt]),
      ...waits.map((w) => w.releasedAt),
    ) ?? now;
  const due = lastMove + OUTSIDE_DEADLINE_MS;
  if (now < due) return { phase: "review-wait", nextAt: due };
  if (rereviewed(onHead) + 1 >= MAX_EXPIRED || pull.review.state === "success") {
    return raise("expired", null, head) ?? { phase: "review-wait" };
  }
  return { phase: "review-wait", reissue: "rereview", nextAt: now + OUTSIDE_DEADLINE_MS };
}

function pullPhase(e: PullFacts, pull: ObservedPull): Partial_ {
  const { runs, waits, headSeenAt, now, raise } = e;
  const head = pull.headSha;
  // raise は決めるだけ（書かない）なので、先に当たったものだけを使う
  const halt = halted(pull.ci) || halted(pull.review) ? raise("check-halted", null, head) : null;
  const next = fixWait(runs, pull, now);
  // 上限の人待ちを人が同じ頭で解いた後は、直しを頼む
  const limited = next?.limit ? raise("fix-limit", null, head) : null;
  const fix = limited ?? (next && { phase: "fix-wait" as const, ...next.wait });
  // 人が閉じて開き直した PR は、新しい commit が積まれるまで Mergify の列に戻らない。開き直した後に頭の commit が替わって
  // いなければ、Approve 待ちにせず人待ちにする。headSeenAt は Worker の時計、reopenedAt は GitHub の時刻なので、
  // ここだけは 2 つの時計を比べる（ずれは秒の単位。開き直しの前後に頭を替えた直後だけ、見分けを誤りうる）
  const reopened = pull.reopenedAt !== null && headSeenAt <= pull.reopenedAt;
  const settled = green(pull) ? approvePhase(reopened, head, raise) : null;
  const decided = halt ?? fix ?? settled;
  if (decided) return decided;
  return reviewWait({ runs, waits, pull, headSeenAt, now, raise });
}

const nextRun = (ledger: Ledger): number => (max(...ledger.runs.map((r) => r.run)) ?? 0) + 1;

const missingOf = (f: LabelFlags): string[] => (f.implement ? [] : [LABELS.implement]);

/** 列から外れた・門のチェックが欠けた AI が作った PR（requeue.ts）は、頭を替える・替わるのを待つ・人待ちにする */
function requeued(d: Derived, ledger: Ledger, obs: Observed, now: number): Derived {
  const step = requeueStep(
    { ...ledger, phase: d.phase, wait: d.wait, actions: d.ledger },
    obs.pull,
    now,
  );
  if (step === null) return d;
  if ("wakeAt" in step) return { ...d, nextAt: Math.min(d.nextAt ?? step.wakeAt, step.wakeAt) };
  if ("settled" in step) return { ...d, ledger: [...d.ledger, step.settled] };
  // この見直しで期限切れの人待ちに決めていたら、requeue.ts の決めたことに替える（人待ちは 1 つだけ）
  const kept = d.ledger.filter((a) => a.type !== "wait");
  return { ...d, ...step, job: null, reissue: null, ledger: [...kept, ...step.ledger] };
}

/** 今の PR に向けて起動する仕事（PR と頭を渡す） */
const PULL_JOBS: ReadonlySet<Job> = new Set<Job>(["fix", "rereview", "reassess"]);

/** 起動の書き込み。job が null（起動しない）なら無い */
function fireOf(job: Job | null, ledger: Ledger, obs: Observed): PlanAction[] {
  if (job === null) return [];
  const pull = obs.pull?.state === "open" ? obs.pull : null;
  const pr = PULL_JOBS.has(job) ? (pull?.number ?? null) : null;
  const sha = pull?.headSha ?? null;
  const mark = { ...reasonMark(job, ledger.runs, pull), ...findingsMark(job, pull) };
  return [{ type: "fire", issue: obs.issue, run: nextRun(ledger), job, pr, sha, ...mark }];
}

/** 1 つの Issue を決める。関門をまたいで数えるのは planAll。書くことは、今の姿との差分だけ（label-of.ts） */
export function plan(ledger: Ledger, obs: Observed, now: number, options: PlanOptions = {}): Plan {
  const sink = options.sink ?? LABEL_SINK;
  // この見直しで書き足すラベルは、付いたものとして決める（書くことの差分は、本当の今の姿 obs と比べる）
  const adding = (options.adding ?? []).filter((l) => !obs.labels.includes(l));
  const seen: Observed = adding.length === 0 ? obs : { ...obs, labels: [...obs.labels, ...adding] };
  const derived = derive(ledger, seen, now, { ...options, autoRefine: autoPick(options, obs) });
  const all = requeued(attendedStep(derived, seen, ledger, now), ledger, obs, now);
  // 止めた待ちは job を持たないので、起動せず、関門の枠も取らない。前提が閉じても、この Issue の出来事は届かないので、
  // src/dispatch/dependents.ts が見直しに積む（前提を外したときは src/github/core/dependencies-event.ts）。取りこぼしは毎時の突き合わせが拾う
  const blockedBy = blockedStart(all.job, obs.blockedBy);
  // 実装しない種類も同じく job を持たせない。ラベルは書き換えず、人が種類か合図を外すまで止めておく
  const excluded = excludedStart(all.job, seen.labels);
  // 閉じる言葉でこの Issue を指す人の PR があれば、新しい着手の job を持たせず、書き込みも人に任せる（derive は Qlty の smell を持つので外で）
  const d = regated(linkedPlan(all, { blockedBy, excluded }, obs, ledger), options.slotless);
  const fire = d.reissue ?? (options.room !== false ? d.job : null);
  const actions: PlanAction[] = [...d.ledger, ...fireOf(fire, ledger, obs)];
  if (obs.pull?.draft && readies(d.phase, labelFlags(seen.labels), obs.pull)) {
    const { number: pr, headSha: sha } = obs.pull;
    actions.push({ type: "ready", issue: obs.issue, pr, sha, review: needsReview(seen.labels) });
  }
  // 足りないものは、人待ちに入るときに 1 回だけ知らせる
  if (actions.some((a) => a.type === "wait" && a.reason === "missing")) {
    // この見直しで書き足すラベルは、足りないものに数えない
    actions.push({ type: "tell", issue: obs.issue, missing: missingOf(labelFlags(seen.labels)) });
  }
  const wait = d.wait === null ? null : WAIT_KIND[d.wait];
  actions.push(...writesOf({ phase: d.writePhase, wait, mode: null, stake: d.stake }, obs, sink));
  const { phase, job, nextAt } = d;
  const auto = d.auto === true;
  const queued = { rank: queueRank(seen.labels, auto), lane: refineLaneOf(seen.labels), auto };
  const stopped = { blockedBy, excluded };
  return { issue: obs.issue, phase, wait: d.wait, job, actions, nextAt, ...queued, ...stopped };
}

const AI_PHASES: ReadonlySet<Phase> = new Set<Phase>([
  "refining",
  "researching",
  "implementing",
  "fixing",
]);
const OUTSIDE_PHASES: ReadonlySet<Phase> = new Set<Phase>(["review-wait", "approve-wait"]);

/** 次の衝突の直しまで空けている（reassess.ts の fixWait）。人待ちにせず、枠を使わない外の番にする */
const resting = (p: Plan): boolean => p.phase === "fix-wait" && p.job === null;

function turnOf(p: Plan): Turn {
  if (p.phase === "done") return "done";
  if (p.job !== null) return "waiting";
  if (AI_PHASES.has(p.phase)) return "ai";
  return OUTSIDE_PHASES.has(p.phase) || resting(p) ? "outside" : "human";
}

/** gate.ts は今の決まりの IssueState で数えるので、導いた状態をその形にする */
export function gateState(p: Plan, ledger: Ledger): IssueState {
  const turn = turnOf(p);
  // 待ちの順は、台帳のいちばん新しい時刻（回が終わった・人待ちを解いた）。無ければ 0（番号の小さい順）
  const since =
    max(...ledger.runs.map((r) => r.endedAt), ...ledger.waits.map((w) => w.releasedAt)) ?? 0;
  return {
    ...initialState(p.issue),
    turn,
    waitingSince: turn === "waiting" ? since : null,
    work: gateWork(p),
    passed: p.phase === "approve-wait" || resting(p),
    rank: p.rank,
    lane: p.lane,
  };
}

/**
 * 開いている Issue をまとめて決め、関門（gate.ts の selectToStart）を導いた状態から回す。直しの待ちは、関門の候補にはするが、
 * 作業中には数えない（数えると、自分の枠で自分が止まる）
 */
export function planAll(
  items: readonly { ledger: Ledger; observed: Observed }[],
  now: number,
  owners?: Owners,
  limits?: Limits,
  options: Omit<PlanOptions, "room"> = {},
): Plan[] {
  const firsts = items.map((i) => ({
    item: i,
    first: plan(i.ledger, i.observed, now, { ...options, room: false }),
  }));
  const states = firsts.map(({ item, first }) => gateState(first, item.ledger));
  const chosen = new Set(selectToStart(states, owners, limits));
  return firsts.map(({ item: i, first }) =>
    chosen.has(i.observed.issue)
      ? plan(i.ledger, i.observed, now, { ...options, room: true })
      : first,
  );
}
