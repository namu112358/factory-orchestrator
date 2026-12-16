import type { HoldReason, IssueState, Phase, StateBase, Turn, Work } from "./types.ts";

/** 名前のある状態ごとの番（記録の from_turn・to_turn と、問い合わせの turn に使う） */
export const TURN_OF: Readonly<Record<Phase, Turn>> = {
  waiting: "waiting",
  starting: "ai",
  working: "ai",
  reviewing: "outside",
  approval: "outside",
  human: "human",
  done: "done",
};

export const PHASES = Object.keys(TURN_OF) as Phase[];

/** 人待ちの理由のすべて（台帳の読み替えで、知らない値を見分ける。理由ごとの表は core/hold.ts） */
export const HOLD_REASONS: readonly HoldReason[] = [
  "signal",
  "interactive",
  "answer",
  "held",
  "expired",
  "halted",
  "ready-failed",
  "fire-failed",
  "fix-limit",
  "failed",
  "pr-closed",
  "human-check",
  "legacy",
];

/**
 * 状態を変えるときに渡す値。名前のある状態を変えるなら phase を、人待ちにするなら理由 hold も一緒に渡す（型で強いる）。
 * 人待ちのまま理由だけを替えるときも、phase: "human" と hold を渡す
 */
export type Patch = Partial<StateBase> &
  (
    | { phase?: undefined; hold?: undefined }
    | { phase: "human"; hold: HoldReason }
    | { phase: Exclude<Phase, "human">; hold?: undefined }
  );

/** 名前のある状態に依らない値だけを取り出す */
export function baseOf(state: IssueState): StateBase {
  return {
    issue: state.issue,
    deadline: state.deadline,
    expired: state.expired,
    stalled: state.stalled,
    run: state.run,
    waitingSince: state.waitingSince,
    work: state.work,
    fixes: state.fixes,
    ciSha: state.ciSha,
    reviewSha: state.reviewSha,
    pr: state.pr,
    reopenedAt: state.reopenedAt,
  };
}

/** 値と名前のある状態から、Issue の状態を作る（番は名前から決める。人待ちの理由が無ければ legacy） */
export function withPhase(base: StateBase, phase: Phase, hold?: HoldReason): IssueState {
  switch (phase) {
    case "waiting":
      return { ...base, turn: "waiting", phase };
    case "starting":
    case "working":
      return { ...base, turn: "ai", phase };
    case "reviewing":
    case "approval":
      return { ...base, turn: "outside", phase };
    case "human":
      return { ...base, turn: "human", phase, hold: hold ?? "legacy" };
    case "done":
      return { ...base, turn: "done", phase };
  }
}

/** 状態に変更を当てる（名前のある状態を変えないときは、人待ちの理由も残す） */
export function patchState(state: IssueState, patch: Patch): IssueState {
  const { phase, hold, ...rest } = patch;
  const base = { ...baseOf(state), ...rest };
  if (phase === undefined) {
    return withPhase(base, state.phase, state.phase === "human" ? state.hold : undefined);
  }
  return withPhase(base, phase, hold);
}

/** Routine が回を取った AI の番か */
export const isWorking = (state: IssueState): boolean => state.phase === "working";

/** Approve 待ち（外の番で、頭の commit で両方が通り、Ready にした後。Issue #122）か */
export const isApproval = (state: IssueState): boolean => state.phase === "approval";

/** 期限切れで係が人の番にした人待ちか（Issue #122） */
export const isExpiredHold = (state: IssueState): boolean =>
  state.phase === "human" && state.hold === "expired";

/**
 * 台帳の 1 行（指揮の SQLite の issues の行を素の値にしたもの）。前の形（Issue #126 より前）の印 claimed・passed・expiredHuman と、
 * 今の形の phase・hold の両方を持ちうる。phase が無い・知らない値の行は、前の形の行として印から読み替える
 */
export type StoredState = Omit<StateBase, "pr" | "reopenedAt"> & {
  pr?: number | null;
  reopenedAt?: number | null;
  turn: Turn;
  claimed?: boolean;
  passed?: boolean;
  expiredHuman?: boolean;
  phase?: string | null;
  hold?: string | null;
};

const isPhase = (v: unknown): v is Phase => typeof v === "string" && Object.hasOwn(TURN_OF, v);
const isHold = (v: unknown): v is HoldReason =>
  typeof v === "string" && (HOLD_REASONS as readonly string[]).includes(v);

/**
 * 前の形の印から、名前のある状態を決める（Issue #126 の読み替え）。
 * AI の番: 回を取っていれば working、無ければ starting。外の番: Approve 待ちの印があれば approval、無ければ reviewing。
 * 人の番の理由: 期限切れの印があれば expired・一度も着手していない（回が 0 で期限が無い）なら signal・ほかは legacy
 * （どの出口から入ったかが台帳に無い。人が needs:* を外すか、着手の合図をそろえると出る）
 */
function legacyPhase(row: StoredState, useHold: boolean): { phase: Phase; hold?: HoldReason } {
  switch (row.turn) {
    case "ai":
      return { phase: row.claimed ? "working" : "starting" };
    case "outside":
      return { phase: row.passed ? "approval" : "reviewing" };
    case "human": {
      if (useHold && isHold(row.hold)) return { phase: "human", hold: row.hold };
      if (row.expiredHuman) return { phase: "human", hold: "expired" };
      const fresh = row.run === 0 && row.deadline === null;
      return { phase: "human", hold: fresh ? "signal" : "legacy" };
    }
    default:
      return { phase: row.turn };
  }
}

/**
 * 名前のある状態が、行の番と前の形の印に合うか（Issue #126。前の版の Worker に戻した間に、番と印だけが書き直された行を見分ける）。
 * 印の無い行（undefined）は、印では比べない
 */
function agrees(row: StoredState, phase: Phase): boolean {
  if (TURN_OF[phase] !== row.turn) return false;
  const hold = isHold(row.hold) ? row.hold : null;
  const flags: [boolean | undefined, boolean][] = [
    [row.claimed, phase === "working"],
    [row.passed, phase === "approval"],
    [row.expiredHuman, phase === "human" && hold === "expired"],
  ];
  return flags.every(([flag, want]) => flag === undefined || flag === want);
}

/** 台帳の行を、Issue の状態に読む。今の形の行（phase がある）はそのまま、前の形の行は印から読み替える */
export function readState(row: StoredState): IssueState {
  const base: StateBase = {
    issue: row.issue,
    deadline: row.deadline,
    expired: row.expired,
    stalled: row.stalled,
    run: row.run,
    waitingSince: row.waitingSince,
    work: row.work,
    fixes: row.fixes,
    ciSha: row.ciSha,
    reviewSha: row.reviewSha,
    pr: row.pr ?? null,
    reopenedAt: row.reopenedAt ?? null,
  };
  if (isPhase(row.phase) && agrees(row, row.phase)) {
    return withPhase(base, row.phase, isHold(row.hold) ? row.hold : undefined);
  }
  // 名前が無い行・番か印と合わない行（前の版の Worker が、名前を書き直さずに番と印だけを書いた）は、印から読み直す。
  // 合わない行の理由は、前の版が書いた番より前のものなので使い回さない
  const { phase, hold } = legacyPhase(row, !isPhase(row.phase));
  return withPhase(base, phase, hold);
}

/**
 * 台帳に書く形。名前のある状態と理由に加えて、前の形の印（claimed・passed・expiredHuman）も名前から決めて書く
 * （前の形の印を読む問い合わせと、前の版の Worker に戻したときのため）
 */
export function toStored(state: IssueState): Required<StoredState> & {
  pr: number | null;
  reopenedAt: number | null;
  phase: Phase;
  hold: HoldReason | null;
  work: Work;
} {
  return {
    ...baseOf(state),
    turn: state.turn,
    claimed: isWorking(state),
    passed: isApproval(state),
    expiredHuman: isExpiredHold(state),
    phase: state.phase,
    hold: state.phase === "human" ? state.hold : null,
  };
}
