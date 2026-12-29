/**
 * 会話で進めた PR（github/core/attended.ts）の決め方。plan.ts が、AI が作った PR と同じに導いたものを、土台との衝突を解く直しだけに
 * 絞る（列への戻し・レビューの起こし直しはしない。中身は会話が進めている）。検査とレビューが通った draft は Ready にする
 */
import { WAIT_DEF } from "../../flow/core/flow.ts";
import { LABELS, type LabelFlags } from "../../flow/core/labels.ts";
import type { Job, Phase, WaitReason } from "../../flow/core/types.ts";
import type { ObservedPull } from "../../github/core/observe.ts";
import type { Stake } from "./label-of.ts";

/** 会話が最後に動いてから、直しの回に任せるまでの長さ（会話が自分で解いている途中に、同じ衝突を解きに行かない） */
export const ATTENDED_QUIET_MS = 30 * 60_000;

/** seenAt: 頭の commit を最初に見た時刻。activeAt: PR を作った・続けた会話が最後に動いた時刻（分からなければ null） */
export const quietAtOf = (seenAt: number, activeAt: number | null): number =>
  Math.max(seenAt, activeAt ?? 0) + ATTENDED_QUIET_MS;

/** 開いた PR を今の PR として進めるか。会話で進めた PR は、実装の回が無くても、衝突だけを直す */
export const drivenByAi = (runs: readonly { job: Job }[], pull: ObservedPull | null): boolean =>
  pull?.attended !== undefined || runs.some((r) => r.job === "implement");

/** 会話で進めた PR が、直しを受け持てない形に替わったときも、人が引き取ったのと同じに回を止める */
export const handsOff = (f: LabelFlags, pull: ObservedPull | null): boolean =>
  f.human || pull?.attended?.outside === true;

/**
 * 会話で進めた draft の PR を Ready にするか。phase が human-driven でなければ、直しの回が動いているか、人待ちの札が付いている。
 * next:human でも human-driven になるので、ここでも見る
 */
export const attendedReady = (phase: Phase, f: LabelFlags, pull: ObservedPull): boolean =>
  phase === "human-driven" && !f.human && pull.attended?.ready === true;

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

/** 台帳の人待ちの行（plan.ts の WaitRow） */
type Waits = readonly {
  reason: WaitReason;
  releasedAt: number | null;
  labelClearedAt: number | null;
}[];

/** 理由のラベルがもう無い */
const labelGone = (reason: WaitReason, labels: readonly string[]): boolean => {
  const kind = WAIT_DEF[reason].kind;
  return kind === null || !labels.includes(kind === "answer" ? LABELS.answer : LABELS.help);
};

/**
 * 衝突が消えたので解く人待ちの理由（この見直しで入ったものは、書き終えてから解く。人が付けた札は、人が外す）。
 * Ready にできなかった人待ちは衝突と関わらないので、plan.ts の UNLOCKS に任せる
 */
const settledWait = (d: Step): WaitReason | null =>
  d.wait === "human" || d.wait === "ready-failed" || d.ledger.some((a) => a.type === "wait")
    ? null
    : d.wait;

type Unwaited<D extends Step> =
  | D
  | (Omit<D, "ledger"> & { ledger: (D["ledger"][number] | Unwait)[] });

/** 衝突していれば、会話が手を離すまで直しを頼まず、その時刻に見直す。衝突が消えていれば頼まない */
const askedStep = <D extends Step>(d: D, idle: D, pull: Attended, now: number): D => {
  const { quietAt } = pull.attended;
  if (!pull.conflict) return idle;
  return quietAt !== null && now < quietAt ? { ...idle, nextAt: quietAt } : d;
};

function waitedStep<D extends Step>(d: D, pull: Attended, seen: Seen, waits: Waits): Unwaited<D> {
  const solved = pull.conflict || pull.conflictPending ? null : settledWait(d);
  if (solved === null) return d;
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

export function attendedStep<D extends Step>(
  d: D,
  seen: Seen,
  waits: Waits,
  now: number,
): Unwaited<D> {
  const { pull } = seen;
  if (!isAttended(pull) || d.phase === "done") return d;
  if (pull.attended.outside === true) return leftStep(d, seen, waits);
  const idle = handedBack(d, seen, waits);
  if (LEFT.has(d.phase)) return idle;
  return d.job !== null || d.reissue !== null
    ? askedStep(d, idle, pull, now)
    : waitedStep(d, pull, seen, waits);
}
