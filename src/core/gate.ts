import { START_DEADLINE_MS, WIP_LIMIT } from "./rules.ts";
import { fireAction, moved, NOT_PASSED, unchanged } from "./step.ts";
import type { Action, IssueState, Step } from "./types.ts";

/** 枠を使う Issue。AI の番と、Approve 待ちでない外の番（rules.ts の WIP_LIMIT） */
const occupiesSlot = (state: IssueState): boolean =>
  state.turn === "ai" || (state.turn === "outside" && !state.passed);

function byWaitingOrder(a: IssueState, b: IssueState): number {
  const at = a.waitingSince ?? Number.MAX_SAFE_INTEGER;
  const bt = b.waitingSince ?? Number.MAX_SAFE_INTEGER;
  return at === bt ? a.issue - b.issue : at - bt;
}

/** 空きの数。AI の番と外の番（Approve 待ちを除く）の Issue の数が上限より少ない分だけ（0 未満にしない） */
export function openSlots(states: readonly IssueState[]): number {
  return Math.max(0, WIP_LIMIT - states.filter(occupiesSlot).length);
}

/** 着手させる Issue の番号。待ちの番の Issue を、待ち始めた順（同じなら番号の小さい順）に、空きの数だけ選ぶ */
export function selectToStart(states: readonly IssueState[]): number[] {
  const slots = openSlots(states);
  if (slots === 0) return [];
  return states
    .filter((state) => state.turn === "waiting")
    .toSorted(byWaitingOrder)
    .slice(0, slots)
    .map((state) => state.issue);
}

/**
 * 待ちの番の Issue を AI の番にする（回の番号を 1 つ上げ、着手までの期限を付け、Routine の起動を頼む）。待ちの番でなければ何もしない。
 * 起動する仕事は、台帳の次の仕事（work。整えか実装）。整えも実装も、同じ枠（WIP_LIMIT）を分け合う。
 * 新しく着手するので、直しの回数（fixes）を 0 に戻す。
 */
export function startWork(state: IssueState, now: number): Step {
  if (state.turn !== "waiting") return unchanged(state);
  const run = state.run + 1;
  return moved(
    state,
    {
      turn: "ai",
      run,
      claimed: false,
      deadline: now + START_DEADLINE_MS,
      waitingSince: null,
      fixes: 0,
      ...NOT_PASSED,
    },
    [fireAction(state.issue, run, state.work)],
  );
}

/** 関門。選んだ Issue を AI の番にした、すべての Issue の次の状態と、することを返す（並びは受け取った順のまま） */
export function admit(
  states: readonly IssueState[],
  now: number,
): { states: IssueState[]; actions: Action[] } {
  const chosen = new Set(selectToStart(states));
  const steps = states.map((state) =>
    chosen.has(state.issue) ? startWork(state, now) : unchanged(state),
  );
  return { states: steps.map((s) => s.state), actions: steps.flatMap((s) => s.actions) };
}
