/**
 * 会話で進めた PR（github/core/attended.ts）の決め方。plan.ts が、AI が作った PR と同じに導いたものを、土台との衝突を解く直しだけに
 * 絞る（Ready・列への戻し・レビューの起こし直しはしない。中身は会話が進めている）
 */
import { WAIT_DEF } from "../../flow/core/flow.ts";
import { LABELS } from "../../flow/core/labels.ts";
import type { Job, Phase, WaitReason } from "../../flow/core/types.ts";
import type { ObservedPull } from "../../github/core/observe.ts";
import type { Stake } from "./label-of.ts";

/** 会話が最後に動いてから、直しの回に任せるまでの長さ（会話が自分で解いている途中に、同じ衝突を解きに行かない） */
export const ATTENDED_QUIET_MS = 30 * 60_000;

/** seenAt: 頭の commit を最初に見た時刻。activeAt: PR を作った・続けた会話が最後に動いた時刻（分からなければ null） */
export const quietAtOf = (seenAt: number | null, activeAt: number | null): number =>
  Math.max(seenAt ?? 0, activeAt ?? 0) + ATTENDED_QUIET_MS;

type Unwait = { type: "unwait"; issue: number; labelCleared: boolean };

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

/** 理由のラベルがもう無い */
const labelGone = (reason: WaitReason, labels: readonly string[]): boolean => {
  const kind = WAIT_DEF[reason].kind;
  return kind === null || !labels.includes(kind === "answer" ? LABELS.answer : LABELS.help);
};

/** 衝突が消えたので解く人待ちの理由（この見直しで入ったものは、書き終えてから解く。人が付けた札は、人が外す） */
const settledWait = (d: Step): WaitReason | null =>
  d.wait === "human" || d.ledger.some((a) => a.type === "wait") ? null : d.wait;

type Unwaited<D extends Step> =
  | D
  | (Omit<D, "ledger"> & { ledger: (D["ledger"][number] | Unwait)[] });

/** 衝突していれば、会話が手を離すまで直しを頼まず、その時刻に見直す。衝突が消えていれば頼まない */
const askedStep = <D extends Step>(d: D, idle: D, pull: Attended, now: number): D => {
  const { quietAt } = pull.attended;
  if (!pull.conflict) return idle;
  return quietAt !== null && now < quietAt ? { ...idle, nextAt: quietAt } : d;
};

function waitedStep<D extends Step>(d: D, idle: D, pull: Attended, seen: Seen): Unwaited<D> {
  const solved = pull.conflict || pull.conflictPending ? null : settledWait(d);
  if (solved === null) return d;
  const labelCleared = labelGone(solved, seen.labels);
  const unwait: Unwait = { type: "unwait", issue: seen.issue, labelCleared };
  return { ...idle, ledger: [...d.ledger, unwait] };
}

/** 直しを頼まず、会話に任せる */
const handedBack = <D extends Step>(d: D): D => ({
  ...d,
  phase: "human-driven",
  wait: null,
  job: null,
  reissue: null,
  nextAt: null,
  stake: d.stake === "ran" ? "settled" : d.stake,
});

const LEFT: ReadonlySet<Phase> = new Set(["human-driven", "approve-wait"]);

const isAttended = (pull: ObservedPull | null): pull is Attended => pull?.attended !== undefined;

export function attendedStep<D extends Step>(d: D, seen: Seen, now: number): Unwaited<D> {
  const { pull } = seen;
  if (!isAttended(pull) || d.phase === "done") return d;
  const idle = handedBack(d);
  if (LEFT.has(d.phase)) return idle;
  return d.job !== null || d.reissue !== null
    ? askedStep(d, idle, pull, now)
    : waitedStep(d, idle, pull, seen);
}
