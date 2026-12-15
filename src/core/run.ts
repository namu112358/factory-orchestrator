import { MAX_FIRE_WAIT_MS, OUTSIDE_DEADLINE_MS, START_DEADLINE_MS } from "./rules.ts";
import { changed, moved, NOT_PASSED, statusAction, unchanged } from "./step.ts";
import { decide } from "./turn.ts";
import type { IssueState, Job, StatusLabel, Step } from "./types.ts";

/**
 * Routine の 1 回の終わり方。pr-created: PR を作った・refined: Issue を整え終えた・fixed: 指摘と落ちた検査を直してブランチを更新した・
 * blocked: 確認事項で止まった・failed: 失敗した
 */
export type DoneOutcome = "pr-created" | "refined" | "fixed" | "blocked" | "failed";

export const DONE_OUTCOMES: readonly DoneOutcome[] = [
  "pr-created",
  "refined",
  "fixed",
  "blocked",
  "failed",
];

/**
 * 仕事ごとに受ける終わり方。blocked・failed はどの仕事でも受ける。pr-created は実装とレビューの起こし直し、refined は整えだけ、
 * fixed は直しだけ。
 * 仕事を足すときは、ここに足す（足さないと、その仕事の終わり方は合わないとして断る）。
 */
const OUTCOMES_BY_JOB: Readonly<Record<Job, readonly DoneOutcome[]>> = {
  implement: ["pr-created", "blocked", "failed"],
  rereview: ["pr-created", "blocked", "failed"],
  refine: ["refined", "blocked", "failed"],
  fix: ["fixed", "blocked", "failed"],
};

/** 終わり方が、回を取ったときの仕事に合うか（合わない `/done` は受けずに断る。Routine は failed で呼び直せる） */
export function outcomeFits(job: Job, outcome: DoneOutcome): boolean {
  return OUTCOMES_BY_JOB[job].includes(outcome);
}

/** `/claim` の本文。sessionId は任意（Routine のセッションの ID。OpenTelemetry の記録を回に結ぶ） */
export type ClaimInput = { issue: number; run: number; sessionId?: string };

/** セッションの ID の形（英数字と `_`・`-`・`.`・`:`。200 文字まで） */
export const SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

/** `/done` の本文（合言葉はヘッダで受ける） */
export type DoneInput = { issue: number; run: number; outcome: DoneOutcome };

const positiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

const asRecord = (input: unknown): Record<string, unknown> | null =>
  typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;

/** `/claim` の本文を確かめる。Issue と回は 1 以上の整数。session_id は任意で、あれば SESSION_ID の形。形が合わなければ null */
export function parseClaimInput(input: unknown): ClaimInput | null {
  const r = asRecord(input);
  if (!r || !positiveInt(r.issue) || !positiveInt(r.run)) return null;
  const sessionId = r.session_id;
  if (sessionId === undefined) return { issue: r.issue, run: r.run };
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return null;
  return { issue: r.issue, run: r.run, sessionId };
}

/** `/done` の本文を確かめる。終わり方は DONE_OUTCOMES のどれか。形が合わなければ null */
export function parseDoneInput(input: unknown): DoneInput | null {
  const r = asRecord(input);
  const outcome = r?.outcome;
  if (!r || !positiveInt(r.issue) || !positiveInt(r.run) || typeof outcome !== "string")
    return null;
  if (!(DONE_OUTCOMES as readonly string[]).includes(outcome)) return null;
  return { issue: r.issue, run: r.run, outcome: outcome as DoneOutcome };
}

/** 今の回の仕事。AI の番は台帳の次の仕事（整え・実装・直し）、外の番はレビューの起こし直し。ほかの番には、Routine の仕事が無い */
export function jobOf(state: IssueState): Job | null {
  if (state.turn === "ai") return state.work;
  if (state.turn === "outside") return "rereview";
  return null;
}

/**
 * 回を取る。実装・整え・直しは core の `claim`（AI の番・まだ取られていない・回が今のもの）で決める。
 * レビューの起こし直しは、外の番で回が今のものなら取れる（状態は変えない）。先の 1 つに絞るのは、呼ぶ側が回ごとに 1 行だけ持つことで行う。
 */
export function claimRun(state: IssueState, run: number, at: number): Step {
  const job = jobOf(state);
  if (job === "implement" || job === "refine" || job === "fix") {
    return decide(state, { type: "claim", run, at });
  }
  if (job === "rereview" && run === state.run) return { state, actions: [], accepted: true };
  return unchanged(state);
}

/** 止めて人の番にする（status:needs-human を写す） */
function toNeedsHuman(state: IssueState): Step {
  return moved(
    state,
    { turn: "human", claimed: false, deadline: null, waitingSince: null, ...NOT_PASSED },
    [statusAction(state.issue, "status:needs-human")],
  );
}

/**
 * 直し終えた（ブランチを更新した）: 外の番に戻し、レビューと CI を待ち直す（外の番の期限。マージ待ちの印は外す）。
 * 直しの回を取っている AI の番からだけ。直しの回数（fixes）は戻さない（上限まで数える）。
 */
function toOutsideAfterFix(state: IssueState, at: number): Step {
  if (state.turn !== "ai" || state.work !== "fix") return unchanged(state);
  return moved(state, {
    turn: "outside",
    claimed: false,
    deadline: at + OUTSIDE_DEADLINE_MS,
    waitingSince: null,
    ...NOT_PASSED,
  });
}

/**
 * 整え終えた: 実装の待ちにする（待ち始めは今。次の仕事を実装にし、status:ready を写す）。整えの回を取っている AI の番からだけ
 */
function toImplementWait(state: IssueState, at: number): Step {
  if (state.turn !== "ai" || state.work !== "refine") return unchanged(state);
  return moved(
    state,
    { turn: "waiting", work: "implement", claimed: false, deadline: null, waitingSince: at },
    [statusAction(state.issue, "status:ready")],
  );
}

/**
 * Routine の終わりを受ける。回が今のものでなければ何もしない。
 * PR を作った: まだ AI の番で、仕事が実装なら外の番にする（PR の出来事が先に届いていれば何もしない）。
 * 整え終えた: 整えの回なら、実装の待ちにする（status:ready を写す。後は今までの流れ）。
 * 直し終えた: 直しの回なら、外の番に戻す（レビューと CI を待ち直す）。
 * 確認事項で止まった: core の `blocked` と同じ。失敗した: 人の番にして status:needs-human を写す。
 */
export function finishRun(state: IssueState, run: number, outcome: DoneOutcome, at: number): Step {
  if (run !== state.run || state.turn === "done") return unchanged(state);
  if (outcome === "refined") return toImplementWait(state, at);
  if (outcome === "fixed") return toOutsideAfterFix(state, at);
  if (outcome === "pr-created") {
    return state.turn === "ai" ? decide(state, { type: "pr-opened", at }) : unchanged(state);
  }
  if (outcome === "blocked") return decide(state, { type: "blocked", at });
  if (state.turn !== "ai" && state.turn !== "outside") return unchanged(state);
  return toNeedsHuman(state);
}

/** その回の起動を待っている（回が今のもの・仕事が合う・実装・整え・直しならまだ取られていない）か */
export function awaitingFire(state: IssueState, run: number, job: Job): boolean {
  if (run !== state.run || jobOf(state) !== job) return false;
  return job === "rereview" || !state.claimed;
}

/** 起動できなかった（やり直しの回数を超えた・やり直しても無駄な応答）。その回をまだ待っていれば、人の番にする */
export function fireFailed(state: IssueState, run: number, job: Job): Step {
  return awaitingFire(state, run, job) ? toNeedsHuman(state) : unchanged(state);
}

const waitFor = (job: Job): number =>
  job === "rereview" ? OUTSIDE_DEADLINE_MS : START_DEADLINE_MS;

/**
 * 起動できた（/fire が成功した）。実装・整え・直しの回で、まだ取られていなければ、着手の期限を起動できた時刻から数え直す
 * （起動が遅れた分だけ、セッションの持ち時間が減らないため）。
 */
export function fireStarted(state: IssueState, run: number, job: Job, at: number): Step {
  if (job === "rereview" || !awaitingFire(state, run, job)) return unchanged(state);
  const deadline = at + START_DEADLINE_MS;
  return deadline === state.deadline ? unchanged(state) : changed(state, { deadline });
}

/** 起動を待った長さが上限（MAX_FIRE_WAIT_MS）に達したか。since: その回の起動を最初に試みた時刻 */
export function fireWaitedTooLong(since: number, now: number): boolean {
  return now - since >= MAX_FIRE_WAIT_MS;
}

/** 起動を待っている回（起動の上限・5xx で /fire を遅らせている）。notBefore: 次に試せる時刻・since: 最初に試みた時刻 */
export type FireWait = { notBefore: number | null; since: number };

/** 起動を待つ回の期限の頭打ち（最初に試みた時刻 + MAX_FIRE_WAIT_MS）。その時刻のアラームで、起動をあきらめる */
export function fireWaitLimit(since: number): number {
  return since + MAX_FIRE_WAIT_MS;
}

/**
 * 期限が来たが、その回はまだ起動を待っている（/fire を遅らせている）。起動が遅れただけなので、期限切れに数えない。
 * 最初に試みてから MAX_FIRE_WAIT_MS を過ぎていれば、起動をあきらめて人の番にする（status:needs-human を写す）。
 * そうでなければ、期限を「次に試せる時刻（過ぎていれば今）+ 着手までの期限（外の番は外の番の期限）」に延ばす。
 * ただし「最初に試みた時刻 + MAX_FIRE_WAIT_MS」より先にはしない（Retry-After が長くても、上限で人の番にする）。
 */
export function holdForFire(state: IssueState, job: Job, wait: FireWait, now: number): Step {
  if (!awaitingFire(state, state.run, job)) return unchanged(state);
  if (fireWaitedTooLong(wait.since, now)) return toNeedsHuman(state);
  const deadline = Math.min(
    Math.max(wait.notBefore ?? now, now) + waitFor(job),
    fireWaitLimit(wait.since),
  );
  return deadline === state.deadline ? unchanged(state) : changed(state, { deadline });
}

/**
 * ラベルの写し（付ける status:*）が、今の番に合うか。合わない写しは、書く前に古くなったもの（人が番を動かした後など）。
 * - status:in-progress: AI の番で回を取っている・外の番（PR を作った後も、着手の写しが遅れて届くことがある）
 * - status:blocked-question・status:needs-human: 人の番
 * - status:ready: 整え終えた後の、実装の待ち（関門を通った後も、まだ取られていなければ合う）。
 *   指揮が status:ready を付けるのは、整え終えたときだけ（ほかは人が付ける）
 */
export function labelFits(state: IssueState, label: StatusLabel): boolean {
  if (label === "status:in-progress") {
    return (state.turn === "ai" && state.claimed) || state.turn === "outside";
  }
  if (label === "status:blocked-question" || label === "status:needs-human") {
    return state.turn === "human";
  }
  if (label === "status:ready") {
    return (
      state.work === "implement" &&
      (state.turn === "waiting" || (state.turn === "ai" && !state.claimed))
    );
  }
  return false;
}

/**
 * cap を渡すと、期限をそれより先にしない（起動を待つ長さの上限。fireWaitLimit）。
 * 起動を notBefore まで遅らせたので、その回の期限を延ばす（起動の上限で待つ間に、期限切れで出し直さないため）。
 * 期限は「起動できる時刻 + 着手までの期限（外の番は外の番の期限）」より短くしない。
 */
export function postponeStart(
  state: IssueState,
  run: number,
  job: Job,
  notBefore: number,
  cap: number = Number.POSITIVE_INFINITY,
): Step {
  if (!awaitingFire(state, run, job)) return unchanged(state);
  const deadline = Math.min(Math.max(state.deadline ?? 0, notBefore + waitFor(job)), cap);
  return deadline === state.deadline ? unchanged(state) : changed(state, { deadline });
}
