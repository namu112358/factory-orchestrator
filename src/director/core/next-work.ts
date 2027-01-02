import { type LabelFlags, labelFlags } from "../../flow/core/labels.ts";
import { autoRefinable, excluded } from "../../flow/core/triage.ts";
import { handedToHuman, type Job, type Phase, type RunEnd } from "../../flow/core/types.ts";
import type { AuthorTrust } from "../../github/core/observe.ts";

type NextWork = { phase: Phase; job?: Job; auto?: boolean };

/** 最後に閉じた後（今の仕事のまとまり）に、AI の回が無い。自動で拾えるのは、この Issue だけ（autoSkipOf と、オーケストレーターが書いた人を聞くかの両方が使う） */
export function noRunsYet(ledger: {
  closedAt: number | null;
  runs: readonly { requestedAt: number }[];
}): boolean {
  const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
  return !ledger.runs.some((r) => r.requestedAt > opened);
}

/** 最後に閉じた後（今の仕事のまとまり）の、いちばん新しい整えの回が、実装に回して終わったか */
export function refinedIn(ledger: {
  closedAt: number | null;
  runs: readonly { requestedAt: number; job: Job; end: RunEnd | null }[];
}): boolean {
  const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
  const last = ledger.runs.findLast((r) => r.requestedAt > opened && r.job === "refine");
  return last?.end === "refined";
}

/** 最後に閉じた後（今の仕事のまとまり）に、AI の実装の回がある（plan.ts の derive の mine と同じ数え方。引き上げた回は数えない） */
export function implementedYet(ledger: {
  closedAt: number | null;
  runs: readonly { requestedAt: number; job: Job; recalled?: boolean }[];
}): boolean {
  const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
  return ledger.runs.some(
    (r) => r.requestedAt > opened && r.job === "implement" && r.recalled !== true,
  );
}

/**
 * 閉じる言葉でこの Issue を指す人の PR を読むか（github/core/linked-read.ts の needsLinkedRead の want）。AI の実装の回があれば、人の
 * PR があっても止めないので読まない（null）。このまとまりに AI の回があれば、合図のラベルを問わず読む（any）
 */
export function linkedWant(ledger: Parameters<typeof implementedYet>[0]): "signal" | "any" | null {
  if (implementedYet(ledger)) return null;
  return noRunsYet(ledger) ? "signal" : "any";
}

/** 人の PR が閉じる言葉で指していれば、止める新しい着手（出し直し・直しは止めない） */
const startJobs: ReadonlySet<Job | null> = new Set<Job | null>(["refine", "research", "implement"]);

/** 新しい着手の前で待つ状態 */
const startPhases: ReadonlySet<Phase> = new Set<Phase>([
  "refine-wait",
  "research-wait",
  "implement-wait",
]);

/** 起動を止める人の PR（閉じる言葉でこの Issue を指す。github/core/linked.ts）の番号。止めなければ null */
function linkedHolding(
  issue: { pull: { state: string } | null; linkedPull?: number | null; labels: readonly string[] },
  ledger: Parameters<typeof implementedYet>[0],
): number | null {
  const linked = issue.linkedPull ?? null;
  if (linked === null || issue.pull?.state === "open" || labelFlags(issue.labels).human) {
    return null;
  }
  return implementedYet(ledger) ? null : linked;
}

/**
 * 枝の形に合わない人の PR が閉じる言葉でこの Issue を指すなら、新しい着手（整え・調査・実装）の job を持たせない（blockedStart・
 * excludedStart と同じく、待ちの状態のままにする。毎時の突き合わせが見直すので、PR が閉じれば起動する。書き込みは linkedPlan が human-driven と同じにする）。
 * AI の実装の回があるまとまり・枝の形の開いた PR があるとき・出し直し（reissue）は変えない
 */
export function linkedStart<D extends { job: Job | null; reissue: Job | null }>(
  d: D,
  issue: Parameters<typeof linkedHolding>[0],
  ledger: Parameters<typeof implementedYet>[0],
): D {
  if (d.reissue !== null || !startJobs.has(d.job)) return d;
  return linkedHolding(issue, ledger) === null ? d : { ...d, job: null };
}

/**
 * 人の PR があるので新しい着手を止めたときの、その PR の番号（GET /state に出す）。p は関門の前の plan の結果で、前提・
 * 実装しない種類で止めたときは、そちらを理由にする。ほかは null
 */
export function linkedHoldOf(
  p: { phase: Phase; job: Job | null; wait: unknown; blockedBy: number; excluded: boolean },
  issue: Parameters<typeof linkedHolding>[0],
  ledger: Parameters<typeof implementedYet>[0],
): number | null {
  if (!startPhases.has(p.phase)) return null;
  if (p.job !== null || p.wait !== null) return null;
  return p.blockedBy > 0 || p.excluded ? null : linkedHolding(issue, ledger);
}

/**
 * 前提・実装しない種類で止めた後に、人の PR で新しい着手を止める。人の PR で止めた Issue は、待ちの状態に残しても、
 * ラベルは人の進めに任せる（writePhase を human-driven と同じ書き込みにする）
 */
export function linkedPlan<
  D extends { job: Job | null; reissue: Job | null; phase: Phase; wait: unknown },
>(
  d: D,
  stop: { blockedBy: number; excluded: boolean },
  issue: Parameters<typeof linkedHolding>[0],
  ledger: Parameters<typeof implementedYet>[0],
): D & { writePhase: Phase } {
  const held = linkedStart(
    stop.blockedBy > 0 || stop.excluded ? { ...d, job: null } : d,
    issue,
    ledger,
  );
  const linked = linkedHoldOf({ ...held, ...stop }, issue, ledger) !== null;
  return { ...held, writePhase: linked ? "human-driven" : held.phase };
}

/** 関門の前で待つ間の状態。作業中の状態のまま待つと、動いている仕事として、触るファイルの重なりでほかの Issue を止める */
const GATE_PHASES: Readonly<Record<Job, Phase>> = {
  refine: "refine-wait",
  research: "research-wait",
  implement: "implement-wait",
  fix: "fix-wait",
  reassess: "fix-wait",
  rereview: "review-wait",
};

/**
 * 関門を通さない出し直し・起こし直しを、関門を通る待ちにする（枠を持っていないとき）。新しい着手ではないので、前提・実装しない
 * 種類・人の PR で着手を止めた後（linkedPlan の後）に呼ぶ
 */
export function regated<
  D extends {
    job: Job | null;
    reissue: Job | null;
    phase: Phase;
    writePhase: Phase;
    nextAt: number | null;
  },
>(d: D, slotless = false): D {
  if (!slotless || d.reissue === null) return d;
  const phase = GATE_PHASES[d.reissue];
  return { ...d, job: d.reissue, reissue: null, phase, writePhase: phase, nextAt: null };
}

/** 自動で拾える Issue を、書いた人で拾わなかった理由（outside: 外の人・unverified: 確かめられなかった） */
export type AutoSkip = Exclude<AuthorTrust, "trusted">;

/** 書いた人の信頼。信頼が無い姿は、確かめられなかったとする */
const trustOf = (issue: { authorTrust?: AuthorTrust }): AuthorTrust =>
  issue.authorTrust ?? "unverified";

/**
 * 合図の無い Issue を自動で拾ってよいか。書いた人を信頼できない Issue は、自動では拾わない（人が付けた next:refine などの札は、
 * 書いた人を問わず進める）
 */
export const autoPick = (options: { autoRefine?: boolean }, issue: { authorTrust?: AuthorTrust }) =>
  options.autoRefine === true && trustOf(issue) === "trusted";

/**
 * 自動で拾える新しい Issue（AI の回も PR も無い、開いた autoRefinable の Issue）を、書いた人を信頼できずに拾わなかった理由。
 * d は書いた人を信頼しないで決めた結果で、何もせず人の番にいるときだけ答える（人が next:refine を付けたものは仕事になる）。
 * 拾った・拾わない理由が無ければ null
 */
export function autoSkipOf(
  d: { phase: Phase; job: Job | null; wait: unknown },
  issue: { open: boolean; pull: unknown; labels: readonly string[]; authorTrust?: AuthorTrust },
  ledger: Parameters<typeof noRunsYet>[0],
  { autoRefine }: { autoRefine?: boolean },
): AutoSkip | null {
  const trust = trustOf(issue);
  if (!autoRefine || trust === "trusted" || !autoRefinable(issue.labels)) return null;
  const idle = d.phase === "human-driven" && d.job === null && d.wait === null;
  return idle && issue.open && issue.pull === null && noRunsYet(ledger) ? trust : null;
}

type LastRun = { job: Job; end: RunEnd | null; toResearch?: boolean };

/** 合図が無いとき、最後の回から決まる次の仕事。人に渡して終えた回の後は、人が合図を付けるまで始めない */
function afterLast({ job, end, toResearch }: LastRun): NextWork | null {
  if (toResearch === true) return { phase: "research-wait", job: "research" };
  if (handedToHuman(end)) return { phase: "human-driven" };
  if (job === "research") return { phase: "research-wait", job };
  return job === "refine" && end !== "refined" ? { phase: "refine-wait", job } : null;
}

/** 合図の付いた仕事を見る順。調査の答えを見てから、人が整えと実装に進めるか決めるので、調査を先にする */
const SIGNAL_JOBS = ["research", "refine", "implement"] as const;

/**
 * plan の 8 段め（次の仕事）のうち、合図と最後の回から決まるもの。自動で拾う（flow/core/triage.ts）のは、このまとまりでオーケストレーターが
 * まだ一度も回を起こしておらず、PR も無い Issue だけ（fresh。着手の後で人が合図を外したもの・マージの後も開いたままの Issue を
 * 拾い直さない）。null なら、呼んだ側が足りないものの人待ちを決める
 */
export function nextWork(
  f: LabelFlags,
  last: LastRun | null,
  fresh: boolean,
  labels: readonly string[],
): NextWork | null {
  const job = SIGNAL_JOBS.find((j) => f[j]);
  if (job !== undefined) return { phase: GATE_PHASES[job], job };
  const continued = last === null ? null : afterLast(last);
  if (continued !== null) return continued;
  return fresh && autoRefinable(labels)
    ? { phase: "refine-wait", job: "refine", auto: true }
    : null;
}

/** 新しい Issue の最初の仕事。分割で作った子の整えは、合図があっても、自動で拾ったものとして 1 日の上限に数える */
export const firstWork = (next: NextWork, issue: { splitChild?: boolean }): NextWork =>
  issue.splitChild === true && next.job === "refine" ? { ...next, auto: true } : next;

/**
 * 前提の Issue（GitHub の Issue の依存の blocked by）が開いている間は、新しく着手しない（リファインメント・調査・実装）。直し・
 * 起こし直し・期限切れの出し直しは止めない（着手した後で前提が足されても、途中で止めない）。答えは止めた前提の数（止めなければ 0）
 */
export const blockedStart = (job: Job | null, blockedBy = 0): number =>
  startJobs.has(job) ? blockedBy : 0;

/**
 * 実装しない種類（flow.json の triage の exclude）は、人や回が合図を付けても新しく着手しない（Epic まるごとを 1 本の PR に
 * しない）。調査は PR を作らないので止めない。直し・起こし直しも止めない（blockedStart と同じ）
 */
export const excludedStart = (job: Job | null, labels: readonly string[]): boolean =>
  (job === "refine" || job === "implement") && excluded(labels);
