import type { OwnerAnswer } from "../../dispatch/core/owner.ts";
import type { Limits } from "../../dispatch/core/ports.ts";
import type { Owners } from "../../dispatch/core/slot.ts";
import { autoRefines, type AutoStage } from "../../flow/core/auto-stage.ts";
import { LABELS } from "../../flow/core/labels.ts";
import { capOf, limitOf } from "../../flow/core/limits.ts";
import type { DoneOutcome, IssueState, Job } from "../../flow/core/types.ts";
import type { Observed } from "../../github/core/observe.ts";
/**
 * plan の台帳を、オーケストレーターの中で書き換える純関数。plan の「台帳に書くこと」を当てる applyPlan と、GitHub からは読めないこと
 * （起動した・取った・生存・終わり）を回の行に書く関数。
 */
import { selectToStart } from "./gate.ts";
import { type AutoSkip, autoSkipOf, linkedHoldOf } from "./next-work.ts";
import {
  gateState,
  plan,
  type HeadRow,
  type Ledger,
  type Plan,
  type PlanAction,
  type PlanOptions,
  type RunRow,
  type WaitRow,
} from "./plan.ts";
import { isRequeueWrite, requestedAfter, type RequeueWrite } from "./requeue.ts";

export function emptyLedger(issue: number): Ledger {
  return { issue, runs: [], waits: [], heads: [], closedAt: null };
}

/** 最後に閉じた後の、解いていない人待ちの行の位置（無ければ -1） */
function currentWait(ledger: Ledger): number {
  const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
  return ledger.waits.findLastIndex((w) => w.since > opened && w.releasedAt === null);
}

export function waiting(ledger: Ledger): boolean {
  return currentWait(ledger) >= 0;
}

export function lastRun(ledger: Ledger): number {
  return Math.max(0, ...ledger.runs.map((r) => r.run));
}

/**
 * いちばん新しい回が、仕事のまとまりの最初の回か（opens）・最初の実装か（implements）。どちらも、起動した直後の台帳で見る。
 * 出し直しと直しの回で、始めたときの控えを替えないため。引き上げた回は始まっていないので、次の回を最初と数える
 */
export function startOf({ runs, closedAt }: Ledger): { opens: boolean; implements: boolean } {
  const opened = closedAt ?? Number.NEGATIVE_INFINITY;
  const current = runs.filter((r) => r.requestedAt > opened && r.recalled !== true);
  const first = current.find((r) => r.job === "implement");
  return {
    opens: current.length === 1,
    implements: first !== undefined && first === current.at(-1),
  };
}

/** GitHub に書くものと stop-run は台帳を変えない。owner は fire で作る回の持ち主 */
export function applyPlan(
  ledger: Ledger,
  actions: readonly PlanAction[],
  now: number,
  owner: string | null = null,
): Ledger {
  const next: Draft = {
    issue: ledger.issue,
    runs: ledger.runs.map((r) => ({ ...r })),
    waits: ledger.waits.map((w) => ({ ...w })),
    heads: ledger.heads.map((h) => ({ ...h })),
    closedAt: ledger.closedAt,
    ...(ledger.updateRequested === undefined ? {} : { updateRequested: ledger.updateRequested }),
  };
  for (const a of actions) {
    if (isRequeueWrite(a)) next.updateRequested = requestedAfter(next.updateRequested, a, now);
    else if (isRunWrite(a)) applyRunAction(next, a);
    else applyAction(next, a, now, owner);
  }
  return next;
}

/** applyPlan が写した台帳。写しだけを書き換える */
type Draft = Ledger & { runs: RunRow[]; waits: WaitRow[]; heads: HeadRow[] };

const newRun = (
  a: Extract<PlanAction, { type: "fire" }>,
  now: number,
  owner: string | null,
): RunRow => ({
  run: a.run,
  job: a.job,
  owner,
  pr: a.pr,
  sha: a.sha,
  requestedAt: now,
  firedAt: null,
  claimedAt: null,
  aliveAt: null,
  end: null,
  endedAt: null,
  madePr: null,
  bodyOnly: a.bodyOnly === true,
  conflictOnly: a.conflictOnly === true,
  ...(a.findings === undefined ? {} : { findings: a.findings }),
});

function applyAction(
  next: Draft,
  a: Exclude<PlanAction, RequeueWrite | RunWrite>,
  now: number,
  owner: string | null,
): void {
  switch (a.type) {
    case "fire": {
      next.runs.push(newRun(a, now, owner));
      break;
    }
    case "wait":
    case "unwait":
    case "label-cleared":
    case "tell": {
      applyWaitAction(next, a, now);
      break;
    }
    case "see-head": {
      seeHead(next, a, now);
      break;
    }
    case "close": {
      next.closedAt = now;
      break;
    }
    case "field":
    case "labels":
    case "ready":
    case "stop-run": {
      break;
    }
    default: {
      a satisfies never;
    }
  }
}

/** 最初に見た時刻を残すため、もう見た頭なら足さない。最後に閉じる前に見た頭は、開き直した後に見た時刻に替える */
function seeHead(next: Draft, a: Extract<PlanAction, { type: "see-head" }>, now: number): void {
  const head = next.heads.find((h) => h.pr === a.pr && h.sha === a.sha);
  if (head === undefined) next.heads.push({ pr: a.pr, sha: a.sha, firstSeenAt: now });
  else if (next.closedAt !== null && head.firstSeenAt <= next.closedAt) head.firstSeenAt = now;
}

/** もうある回の行を変えるもの */
type RunWrite = Extract<PlanAction, { type: "end-run" | "bind-pr" | "run-passed" }>;
const isRunWrite = (a: PlanAction): a is RunWrite =>
  ["end-run", "bind-pr", "run-passed"].includes(a.type);

function applyRunAction(next: Draft, a: RunWrite): void {
  const r = next.runs.find((x) => x.run === a.run);
  if (r === undefined) return;
  if (a.type === "bind-pr") r.madePr = a.pr;
  else if (a.type === "run-passed") r.passedSince = true;
  else if (r.end === null) {
    r.end = a.end;
    r.endedAt = a.at;
  }
}

function releaseCurrentWait(next: Draft, labelCleared: boolean, now: number): void {
  const w = next.waits[currentWait(next)];
  if (w === undefined) return;
  w.releasedAt = now;
  if (labelCleared) w.labelClearedAt = now;
}

function markLabelCleared(next: Draft, since: number, now: number): void {
  for (const w of next.waits) {
    if (w.since === since && w.releasedAt !== null && w.labelClearedAt === null) {
      w.labelClearedAt = now;
    }
  }
}

const newWait = (a: Extract<PlanAction, { type: "wait" }>, now: number): WaitRow => ({
  reason: a.reason,
  since: now,
  labelWrittenAt: a.labelWritten ? now : null,
  releasedAt: null,
  labelClearedAt: null,
  run: a.run,
  sha: a.sha,
  toldAt: null,
  ...(a.unfinished === true ? { unfinished: true } : {}),
});

function applyWaitAction(
  next: Draft,
  a: Extract<PlanAction, { type: "wait" | "unwait" | "label-cleared" | "tell" }>,
  now: number,
): void {
  switch (a.type) {
    case "wait": {
      next.waits.push(newWait(a, now));
      break;
    }
    case "unwait": {
      releaseCurrentWait(next, a.labelCleared, now);
      break;
    }
    case "label-cleared": {
      markLabelCleared(next, a.since, now);
      break;
    }
    case "tell": {
      const w = next.waits[currentWait(next)];
      if (w) w.toldAt = now;
      break;
    }
  }
}

/**
 * 起動する回の番号を、床（台帳を作った時に、その Issue で前に使っていた回の番号）より上にする。D1 の回の行（runs）と、
 * オーケストレーターの取った記録（claims）で、前の回と重ならないため
 */
export function liftRuns<P extends Plan>(p: P, floor: number): P {
  if (floor <= 0) return p;
  return {
    ...p,
    actions: p.actions.map((a) =>
      a.type === "fire" && a.run <= floor ? { ...a, run: floor + 1 } : a,
    ),
  };
}

function patchRun(ledger: Ledger, run: number, patch: (r: RunRow) => RunRow | null): Ledger {
  const i = ledger.runs.findIndex((r) => r.run === run);
  const current = ledger.runs[i];
  if (current === undefined) return ledger;
  const next = patch(current);
  if (next === null) return ledger;
  return { ...ledger, runs: ledger.runs.map((r, k) => (k === i ? next : r)) };
}

export function awaitingFire(ledger: Ledger, run: number, job: Job): boolean {
  const r = ledger.runs.find((x) => x.run === run);
  return r?.job === job && r.end === null && r.firedAt === null && r.claimedAt === null;
}

export function fired(ledger: Ledger, run: number, job: Job, at: number): Ledger {
  if (!awaitingFire(ledger, run, job)) return ledger;
  return patchRun(ledger, run, (r) => ({ ...r, firedAt: at }));
}

export function fireGaveUp(ledger: Ledger, run: number, job: Job, at: number): Ledger {
  if (!awaitingFire(ledger, run, job)) return ledger;
  return patchRun(ledger, run, (r) => ({ ...r, end: "fire-failed", endedAt: at }));
}

/** まだ取られていない、いちばん新しい回 */
function claimable(ledger: Ledger, run: number): RunRow | null {
  const r = ledger.runs.find((x) => x.run === run);
  if (!r || run !== lastRun(ledger) || r.end !== null || r.claimedAt !== null) return null;
  return r;
}

/** 起動したセッションが宛先違いで断った。起動の結果より先に届くこともある。取られた回・終わった回・古い回なら null */
export function refused(ledger: Ledger, run: number, at: number): Ledger | null {
  if (claimable(ledger, run) === null) return null;
  return patchRun(ledger, run, (x) => ({ ...x, end: "fire-mismatch", endedAt: at }));
}

/**
 * まだ取られていない、いちばん新しい回を引き上げる（人の名義の PR の作り直しを始めるとき）。終えた回なので、積まれた起動は
 * /fire を呼ばず、起動済みのセッションも取れない。期限切れにも起動の失敗にも数えない。引き上げる回が無ければ null
 */
export function recalled(ledger: Ledger, at: number): { ledger: Ledger; run: number } | null {
  const run = lastRun(ledger);
  if (claimable(ledger, run) === null) return null;
  const end = { end: "stopped", endedAt: at, recalled: true } as const;
  return { run, ledger: patchRun(ledger, run, (r) => ({ ...r, ...end })) };
}

/** `/claim`。起動の結果より先に届いたら、取った時刻を起動した時刻にもする */
export function claimed(
  ledger: Ledger,
  run: number,
  at: number,
): { ledger: Ledger; job: Job } | null {
  const r = claimable(ledger, run);
  if (r === null) return null;
  return {
    job: r.job,
    ledger: patchRun(ledger, run, (x) => ({ ...x, claimedAt: at, firedAt: x.firedAt ?? at })),
  };
}

export function alive(ledger: Ledger, run: number, at: number): Ledger {
  return patchRun(ledger, run, (r) =>
    r.claimedAt === null || r.end !== null ? null : { ...r, aliveAt: Math.max(r.aliveAt ?? 0, at) },
  );
}

/** `/done`。もう終わった回（期限切れ・止めた・起動の失敗）と、新しい回があるものは stale */
export function finished(
  ledger: Ledger,
  run: number,
  outcome: DoneOutcome,
  at: number,
): { ledger: Ledger; stale: boolean } {
  const r = ledger.runs.find((x) => x.run === run);
  if (r?.end !== null || run !== lastRun(ledger)) return { ledger, stale: true };
  return {
    ledger: patchRun(ledger, run, (x) => ({ ...x, end: outcome, endedAt: at })),
    stale: false,
  };
}

/** 答え待ちに入った回の問い（claims の comment_id・done_at。どちらも無ければ null） */
export type Question = { commentId: number | null; doneAt: number | null };

type Answer = { commentId: number; at: number };

/**
 * 答えが問いより後か。問いのコメントの番号と比べ、番号が無ければ回の終わりを受けた時刻（無ければ人待ちに入った時刻 since）と
 * コメントの時刻を比べる
 */
function isAfterQuestion(answer: Answer, question: Question | null, since: number): boolean {
  const asked = question?.commentId ?? null;
  return asked !== null ? answer.commentId > asked : answer.at > (question?.doneAt ?? since);
}

/**
 * 人の答えのコメント（github/core/answer.ts）を、今の答え待ちの行に書く。答え待ちでない・もう答えが届いている・問いより前の
 * コメントなら、台帳を変えない（覚えておかない）
 */
export function answered(
  ledger: Ledger,
  questionOf: (run: number) => Question | null,
  answer: Answer,
  now: number,
): Ledger {
  const i = currentWait(ledger);
  const w = ledger.waits[i];
  if (w?.reason !== "answer" || (w.answeredAt ?? null) !== null) return ledger;
  const question = w.run === null ? null : questionOf(w.run);
  if (!isAfterQuestion(answer, question, w.since)) return ledger;
  return {
    ...ledger,
    waits: ledger.waits.map((x, k) => (k === i ? { ...x, answeredAt: now } : x)),
  };
}

const waitLabel = (w: WaitRow): string | null => {
  if (w.reason === "human" || w.reason === "missing") return null;
  return w.reason === "answer" ? LABELS.answer : LABELS.help;
};

function waitWritten(w: WaitRow, label: string, sync: LabelNames, now: number): WaitRow {
  const wrote = w.labelWrittenAt === null && sync.add.includes(label);
  if (w.releasedAt === null) return wrote ? { ...w, labelWrittenAt: now } : w;
  // 理由のラベルを書く写しが、人待ちを解いた後に流れた（書く前に原因が消えた）: 付いたラベルは消し残しとして、
  // 外し終えていないことにする（次の見直しが外す。人が止めたと読まない）
  if (wrote) return { ...w, labelWrittenAt: now, labelClearedAt: null };
  const cleared = w.labelClearedAt === null && sync.remove.includes(label);
  return cleared ? { ...w, labelClearedAt: now } : w;
}

type LabelNames = { add: readonly string[]; remove: readonly string[] };

/** 人待ちの理由のラベルを書き終えた・外し終えた時刻を、今のまとまりの行に書く */
export function waitsWritten(ledger: Ledger, sync: LabelNames, now: number): WaitRow[] {
  const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
  return ledger.waits.map((w) => {
    const label = waitLabel(w);
    return label === null || w.since <= opened ? w : waitWritten(w, label, sync, now);
  });
}

/**
 *  next:implement を外し終えた（ラベルの写しを書き終えた）。前の見直し（phase）が「人が進めている」で、このまとまりに
 * AI の回があるなら、AI の回の PR がマージされて Issue が開いたままの、仕事のまとまりの終わり（plan が next:implement を外すのは、
 * ほかに閉じたときと、調査を始めたときだけ）なので、ここで台帳のまとまりを閉じる。外し終えた後に人が付け直した
 * next:implement は、次の見直しで新しいまとまりの合図として読む（もう一度外さない）。最後の回が調査なら、外したのは調査の始まり
 * （写しを書き終えた知らせが、調査の終わりより後に届いた）なので、閉じない
 */
export function readyCleared(
  ledger: Ledger,
  removed: readonly string[],
  phase: string | null,
  at: number,
): Ledger {
  const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
  const last = ledger.runs.findLast((r) => r.requestedAt > opened);
  const ran = last !== undefined && last.job !== "research";
  if (phase !== "human-driven" || !ran || !removed.includes(LABELS.implement)) return ledger;
  return { ...ledger, closedAt: at };
}

/**
 * AI がこの Issue を進めているか（人の PR を同じブランチから作らせない）。回が終わった後も、実装の回のあるまとまりは、
 * 人が引き取る（human-driven）まで、AI が PR の直しと人待ちの続きを受け持つ。引き取った後は、終わりを知らせずに落ちた
 * rereview の回の行が開いたまま残っていても、数えない（この行は期限でも引き取りでも閉じない）。引き上げた回も数えない
 */
export function heldByAi(ledger: Ledger, phase: string | null): boolean {
  const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
  if (phase === "human-driven") return false;
  return ledger.runs
    .filter((r) => r.requestedAt > opened && r.recalled !== true)
    .some((r) => r.end === null || r.job === "implement");
}

/** `/owner` の答え。人が止めた回は stale になり、セッションは外へ送る前に降りる */
export function ownerOfRun(
  claim: { run: number; outcome: string | null } | null,
  ledger: Ledger | null,
): OwnerAnswer {
  if (!claim) return "unknown";
  if (claim.outcome !== null || ledger === null) return "stale";
  const r = ledger.runs.find((x) => x.run === claim.run);
  if (r?.end !== null || claim.run !== lastRun(ledger)) return "stale";
  return "current";
}

/** 関門の材料（ほかの Issue・枠の上限・待たせるか） */
type PlanGate = {
  others: readonly IssueState[];
  waitingSince: number;
  owners?: Owners;
  limits?: Limits;
  options?: Omit<PlanOptions, "room">;
  held?: (first: Plan & { job: Job }) => boolean;
};

/**
 * 1 つの Issue を、関門を含めて決める（planAll と同じ数え方）。ほかの Issue は、オーケストレーターが前に導いた状態（others）で数える。
 * held が真の仕事（起動の口の残りが少ない・自動で拾う 1 日の上限に届いたなど）は、枠が空いていても起動せず、待ちのままにする
 */
export function planOne(
  ledger: Ledger,
  observed: Observed,
  now: number,
  { others, waitingSince, owners, limits, options = {}, held = () => false }: PlanGate,
): Planned {
  const first = plan(ledger, observed, now, { ...options, room: false });
  // 書いた人で拾わない Issue は仕事にならないので、枠の有無で変わらない
  const autoSkip = autoSkipOf(first, observed, ledger, options);
  const linkedHold = linkedHoldOf(first, observed, ledger);
  const { job } = first;
  if (job === null || held({ ...first, job })) return { ...first, autoSkip, linkedHold };
  const mine: IssueState = { ...gateState(first, ledger), waitingSince };
  const states = [...others.filter((s) => s.issue !== observed.issue), mine];
  const chosen = selectToStart(states, owners, limits);
  const p = chosen.includes(observed.issue)
    ? plan(ledger, observed, now, { ...options, room: true })
    : first;
  return { ...p, autoSkip, linkedHold };
}

/**
 * autoSkip: 自動で拾える新しい Issue を、書いた人で拾わなかった理由（next-work.ts の autoSkipOf。GET /state に出す）。
 * linkedHold: 閉じる言葉でこの Issue を指す人の PR があるので起動しなかったときの、その PR の番号（next-work.ts の linkedHoldOf）
 */
export type Planned = Plan & { autoSkip: AutoSkip | null; linkedHold: number | null };

/** どれも任意。秘密でない */
export type PlanVars = {
  PLAN_COALESCE_MS?: string;
  PLAN_READS_PER_HOUR?: string;
  PLAN_CONFLICT_RECHECK_MS?: string;
  PLAN_AUTO_REFINE?: string;
  PLAN_AUTO_PICK_PER_DAY?: string;
  AUTO_START_PER_DAY?: string;
  PLAN_OVERLAP_GATE?: string;
};

/**
 * coalesceMs: 合図から見直すまで待つ長さ（同じ Issue の合図を 1 回の見直しにまとめる）。readsPerHour: 1 時間に GitHub を読む
 * 回数の上限（無い・読めなければ null で、上限無し。効き方は core/read-hold.ts）。conflictRecheckMs: 衝突を
 * 読んだら GitHub が計算中だったとき、もう一度見直すまでの間。autoRefine: 合図の無い Issue も自動のリファインメントで拾うか
 * （flow/core/triage.ts。リポジトリごとに明示して入れるか、stage が wide のとき。既定は切）。autoPickPerDay: その 1 日の件数の
 * 上限（無い・読めなければ null で、上限無し。stage が wide なら AUTO_START_PER_DAY）。overlapGate: 触るファイルが重なる仕事が動いている間、
 * 実装に着手しないか（core/overlap.ts。既定は入）
 */
export type PlanSettings = {
  coalesceMs: number;
  readsPerHour: number | null;
  conflictRecheckMs: number;
  autoRefine: boolean;
  autoPickPerDay: number | null;
  overlapGate: boolean;
  stage: AutoStage;
};

export const DEFAULT_COALESCE_MS = 3_000;
export const DEFAULT_CONFLICT_RECHECK_MS = 45_000;
/** 衝突が計算中で続けて読み直す回数の上限（超えたら、毎時の突き合わせに任せる） */
export const MAX_CONFLICT_RECHECKS = limitOf("conflict-rechecks");

const nonNegative = <T>(raw: string | undefined, fallback: T): number | T => {
  const v = (raw ?? "").trim();
  if (!/^\d+$/u.test(v)) return fallback;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : fallback;
};

/** 読めない値は既定 */
export function planSettings(vars: PlanVars, stage: AutoStage = "standard"): PlanSettings {
  const readsPerHour = nonNegative(vars.PLAN_READS_PER_HOUR, capOf("reads-per-hour"));
  return {
    coalesceMs: nonNegative(vars.PLAN_COALESCE_MS, DEFAULT_COALESCE_MS),
    readsPerHour: readsPerHour === null ? null : Math.max(1, readsPerHour),
    conflictRecheckMs: Math.max(
      1_000,
      nonNegative(vars.PLAN_CONFLICT_RECHECK_MS, DEFAULT_CONFLICT_RECHECK_MS),
    ),
    autoRefine: autoRefines(stage, vars.PLAN_AUTO_REFINE),
    autoPickPerDay:
      stage === "wide"
        ? nonNegative(vars.AUTO_START_PER_DAY, capOf("auto-start-per-day"))
        : nonNegative(vars.PLAN_AUTO_PICK_PER_DAY, capOf("auto-pick-per-day")),
    overlapGate: vars.PLAN_OVERLAP_GATE !== "false",
    stage,
  };
}

/** 衝突が計算中だったときの読み直し。done は続けて読み直した回数 */
export function conflictRecheck(
  pending: boolean,
  done: number,
  now: number,
  delayMs: number,
): { count: number; at: number | null } {
  if (!pending) return { count: 0, at: null };
  if (done >= MAX_CONFLICT_RECHECKS) return { count: done, at: null };
  return { count: done + 1, at: now + delayMs };
}
