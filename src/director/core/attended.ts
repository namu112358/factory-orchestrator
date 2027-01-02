/**
 * 会話で進めた PR（github/core/attended.ts）の決め方。plan.ts が、AI が作った PR と同じに導いたものを、土台との衝突を解く直しだけに
 * 絞る（列への戻し・レビューの起こし直しはしない。中身は会話が進めている）。検査とレビューが通った draft は Ready にする。
 * チェックが付かない・終わらない間は Ready にせず、頭も替えず（会話の次の push が断られる）、長く続けば人に知らせる。
 * Ready の後に、落ちた・終わらないチェックが残ったときも同じ
 */
import { WAIT_DEF } from "../../flow/core/flow.ts";
import { LABELS, type LabelFlags } from "../../flow/core/labels.ts";
import { limitMs } from "../../flow/core/limits.ts";
import { OUTSIDE_DEADLINE_MS } from "../../flow/core/rules.ts";
import type { Job, Phase, WaitReason } from "../../flow/core/types.ts";
import { gatesMissing, type ObservedPull } from "../../github/core/observe.ts";
import { countsAsTold, type Release } from "./end-wait.ts";
import type { Stake } from "./label-of.ts";
import { heldOpen } from "./pull-state.ts";
import { gateTellDue, UNWAIT_GAP_MS } from "./requeue.ts";

/** 会話が最後に動いてから、直しの回に任せるまでの長さ（会話が自分で解いている途中に、同じ衝突を解きに行かない） */
export const ATTENDED_QUIET_MS = limitMs("attended-quiet");

/** seenAt: 頭の commit を最初に見た時刻。activeAt: PR を作った・続けた会話が最後に動いた時刻（分からなければ null） */
export const quietAtOf = (seenAt: number, activeAt: number | null): number =>
  Math.max(seenAt, activeAt ?? 0) + ATTENDED_QUIET_MS;

/** 開いた PR を今の PR として進めるか。会話で進めた PR は、実装の回が無くても、衝突だけを直す */
export const drivenByAi = (
  runs: readonly { job: Job; recalled?: boolean }[],
  pull: ObservedPull | null,
): boolean =>
  pull?.attended !== undefined || runs.some((r) => r.job === "implement" && r.recalled !== true);

/** 会話で進めた PR が、直しを受け持てない形に替わったときも、人が引き取ったのと同じに回を止める */
export const handsOff = (f: LabelFlags, pull: ObservedPull | null): boolean =>
  f.human || pull?.attended?.outside === true;

/**
 * 会話で進めた draft の PR を Ready にするか。phase が human-driven でなければ、直しの回が動いているか、人待ちの札が付いている。
 * next:human でも human-driven になるので、ここでも見る
 */
const attendedReady = (phase: Phase, f: LabelFlags, pull: ObservedPull): boolean =>
  phase === "human-driven" && !f.human && pull.attended?.ready === true;

const stopped = (pull: ObservedPull): boolean => gatesMissing(pull) || heldOpen(pull);

/**
 * draft を Ready にするか。付くはずの門のチェックが欠けている間と、PR に next:human が付いている間はしない（会話で進めた PR では、
 * ready がもう見ている）。AFK の間に衝突したまま置く PR も、衝突が解けるまでしない（マージできない PR を、見てよいものとして人に届けない）
 */
export const readies = (phase: Phase, f: LabelFlags, pull: ObservedPull): boolean => {
  const mergeable = !stopped(pull) && !pull.conflict;
  return (phase === "approve-wait" && mergeable) || attendedReady(phase, f, pull);
};

type Unwait = { type: "unwait"; issue: number; labelCleared: boolean };

/** 進めないまま長く続いた理由。unfinished: 検査かレビューが付かない・終わらない（Ready の後は、落ちたままも） */
type StuckReason = { reason: "gate-missing" } | { reason: "expired"; unfinished: true };

type StuckWait = StuckReason & {
  type: "wait";
  issue: number;
  labelWritten: false;
  run: null;
  sha: string;
};

type Step = {
  phase: Phase;
  wait: WaitReason | null;
  job: Job | null;
  reissue: Job | null;
  nextAt: number | null;
  stake: Stake;
  ledger: readonly { type: string }[];
};

type Attended = ObservedPull & Required<Pick<ObservedPull, "attended">>;

type Seen = { issue: number; labels: readonly string[]; pull: ObservedPull | null };

/** 台帳の人待ちの行（plan.ts の WaitRow） */
type Waits = readonly (Release & { reason: WaitReason; since: number; unfinished?: boolean })[];

/** 台帳のうち、決めるのに使うもの（plan.ts の Ledger） */
type Rows = {
  waits: Waits;
  heads: readonly { pr: number; sha: string; firstSeenAt: number }[];
  closedAt: number | null;
};

/** 決めるのに読むもの */
type Context = { pull: Attended; seen: Seen; rows: Rows; now: number };

/** 理由のラベルがもう無い */
const labelGone = (reason: WaitReason, labels: readonly string[]): boolean => {
  const kind = WAIT_DEF[reason].kind;
  return kind === null || !labels.includes(kind === "answer" ? LABELS.answer : LABELS.help);
};

/**
 * 衝突が消えたので解く人待ちの理由（この見直しで入ったものは、書き終えてから解く。人が付けた札は、人が外す）。
 * Ready にできない人待ちは衝突と関わらないので、plan.ts の UNLOCKS に任せる
 */
function settledWait(d: Step, waits: Waits): WaitReason | null {
  const unfinished = waits.findLast((w) => w.releasedAt === null)?.unfinished === true;
  const kept = unfinished || (d.wait !== null && KEPT.has(d.wait));
  return kept || d.ledger.some((a) => a.type === "wait") ? null : d.wait;
}

const KEPT: ReadonlySet<WaitReason> = new Set(["human", "ready-failed", "gate-missing"]);

type Unwaited<D extends Step> =
  | D
  | (Omit<D, "ledger"> & { ledger: (D["ledger"][number] | Unwait | StuckWait)[] });

/** 前の衝突の直しから間を空けている（reassess.ts の fixWait）なら、その終わる時刻 */
const restUntil = (d: Step): number | null =>
  d.phase === "fix-wait" && d.job === null ? d.nextAt : null;

/**
 * 衝突していれば、会話が手を離し、前の衝突の直しからの間が空くまで直しを頼まず、その時刻に見直す。衝突が消えていれば頼まない
 */
const askedStep = <D extends Step>(d: D, idle: D, pull: Attended, now: number): D => {
  if (!pull.conflict) return idle;
  const until = Math.max(pull.attended.quietAt ?? 0, restUntil(d) ?? 0);
  return now < until ? { ...idle, nextAt: until } : d;
};

function waitedStep<D extends Step>(d: D, pull: Attended, seen: Seen, waits: Waits): Unwaited<D> {
  const solved = pull.conflict || pull.conflictPending ? null : settledWait(d, waits);
  // 起動を待つ間に人が止めると、回の行が無いまま state:working だけが残る
  if (solved === null) return d.stake === "none" ? { ...d, stake: "ran" } : d;
  const labelCleared = labelGone(solved, seen.labels);
  const unwait: Unwait = { type: "unwait", issue: seen.issue, labelCleared };
  return handedBack({ ...d, ledger: [...d.ledger, unwait] }, seen, waits);
}

/**
 * 会話に戻すときに、自動で付けた人待ちのラベルのうち、まだ外し終えていないものも外す。人が付けた札は残す（next:human が
 * 付いている間は、ラベルを人が触っているので、Issue と同じく触らない）
 */
function stakeOf({ stake, ledger }: Step, { labels }: Seen, waits: Waits): Stake {
  if (stake === "merged") return stake;
  // 起動を待つ間に衝突が消えると、回の行が無いまま state:working だけが残るので、回が無くても外す
  if (labels.includes(LABELS.human)) return "ran";
  const releasing = ledger.some((a) => a.type === "unwait");
  const left = waits.findLast(
    (w) => w.labelClearedAt === null && (w.releasedAt !== null || releasing),
  );
  const kind = left === undefined ? null : WAIT_DEF[left.reason].kind;
  return kind === null ? "ran" : `settled-${kind}`;
}

/** 直しを受け持てない形に替わった PR は、解いていない人待ちも解いて手を離す */
function leftStep<D extends Step>(d: D, seen: Seen, waits: Waits): Unwaited<D> {
  const current = waits.findLast((w) => w.releasedAt === null);
  if (current === undefined) return handedBack(d, seen, waits);
  const labelCleared = labelGone(current.reason, seen.labels);
  const unwait: Unwait = { type: "unwait", issue: seen.issue, labelCleared };
  return handedBack({ ...d, ledger: [...d.ledger, unwait] }, seen, waits);
}

/** 直しを頼まず、会話に任せる */
const handedBack = <D extends Step>(d: D, seen: Seen, waits: Waits): D => ({
  ...d,
  phase: "human-driven",
  wait: null,
  job: null,
  reissue: null,
  nextAt: null,
  stake: stakeOf(d, seen, waits),
});

const LEFT: ReadonlySet<Phase> = new Set(["human-driven", "approve-wait"]);

const isAttended = (pull: ObservedPull | null): pull is Attended => pull?.attended !== undefined;

/** 同じ理由で知らせた人待ちか（回の期限切れや衝突から来た expired は、チェックを待つ知らせに数えない） */
const sameTell = (w: Waits[number], stuck: StuckReason): boolean =>
  w.reason === stuck.reason && (stuck.reason !== "expired" || w.unfinished === true);

/**
 * 今の頭について、もう知らせたか。人待ちの間に替わった頭も、知らせたものとする（push のたびに知らせ直さない）。解いた後に
 * 見た新しい頭は、また数える（衝突で解いた後も欠けたままのとき、だれにも知らされずに残さない）。
 * 閉じる前の知らせは、開き直したら数えない
 */
function told(stuck: StuckReason, seenAt: number, { waits, closedAt }: Rows): boolean {
  return waits
    .filter((w) => sameTell(w, stuck) && w.since > (closedAt ?? -Infinity) && countsAsTold(w))
    .some((w) => w.releasedAt === null || w.releasedAt >= seenAt);
}

/** 今の頭を最初に見た時刻（最後に閉じた後だけ。まだ見ていなければ null） */
const headSeenAt = (pull: Attended, { heads, closedAt }: Rows): number | null =>
  heads.find(
    (h) =>
      h.pr === pull.number && h.sha === pull.headSha && h.firstSeenAt > (closedAt ?? -Infinity),
  )?.firstSeenAt ?? null;

/** 進めない理由と、人に知らせる時刻。待つものが無ければ null。checksMovedAt は GitHub の時刻（plan.ts の reviewWait と同じ例外） */
function stuckOn(pull: Attended, seenAt: number): { stuck: StuckReason; due: number } | null {
  if (pull.attended.unfinished === true) {
    const due = Math.max(seenAt, pull.checksMovedAt ?? 0) + OUTSIDE_DEADLINE_MS;
    return { stuck: { reason: "expired", unfinished: true }, due };
  }
  const due = gateTellDue(pull);
  return due === null ? null : { stuck: { reason: "gate-missing" }, due };
}

/** チェックを待って進めない PR は、知らせる時刻に見直し、過ぎていれば人待ちにする（next:human では触らない） */
function stuckStep<D extends Step>(
  d: Unwaited<D>,
  { pull, seen, rows, now }: Context,
): Unwaited<D> {
  const mine = d.phase === "human-driven" && !seen.labels.includes(LABELS.human);
  const seenAt = headSeenAt(pull, rows);
  const waiting = mine ? stuckOn(pull, seenAt ?? now) : null;
  if (waiting === null || told(waiting.stuck, seenAt ?? Infinity, rows)) return d;
  const { stuck, due } = waiting;
  const releasing = d.ledger.some((a) => a.type === "unwait");
  const at = releasing ? Math.max(due, now + UNWAIT_GAP_MS) : due;
  if (now < at) return { ...d, nextAt: at };
  const wait: StuckWait = {
    type: "wait",
    issue: seen.issue,
    ...stuck,
    labelWritten: false,
    run: null,
    sha: pull.headSha,
  };
  return { ...d, phase: "human-wait", wait: stuck.reason, ledger: [...d.ledger, wait] };
}

export function attendedStep<D extends Step>(
  d: D,
  seen: Seen,
  rows: Rows,
  now: number,
): Unwaited<D> {
  const { pull } = seen;
  if (!isAttended(pull) || d.phase === "done") return d;
  if (pull.attended.outside === true) return leftStep(d, seen, rows.waits);
  const context: Context = { pull, seen, rows, now };
  return stuckStep(conflictStep(d, context), context);
}

/** 土台との衝突だけを直し、ほかは会話に任せる。AFK の間に置く衝突（conflict-hold.ts）も会話に任せ、AFK が切れる時刻に見直す */
function conflictStep<D extends Step>(d: D, { pull, seen, rows, now }: Context): Unwaited<D> {
  const { waits } = rows;
  const idle = handedBack(d, seen, waits);
  if (d.phase === "approve-wait" && pull.conflict) return { ...idle, nextAt: d.nextAt };
  if (LEFT.has(d.phase)) return idle;
  return d.job !== null || d.reissue !== null || restUntil(d) !== null
    ? askedStep(d, idle, pull, now)
    : waitedStep(d, pull, seen, waits);
}
