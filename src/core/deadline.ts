import {
  MAX_EXPIRED,
  OUTSIDE_DEADLINE_MS,
  START_DEADLINE_MS,
  STOP_REMOVE_LABELS,
} from "./rules.ts";
import { changed, fireAction, labelAction, unchanged } from "./step.ts";
import type { IssueState, Step } from "./types.ts";

function reissue(state: IssueState, now: number, expired: number): Step {
  const run = state.run + 1;
  if (state.turn === "outside") {
    return changed(state, { run, expired, deadline: now + OUTSIDE_DEADLINE_MS }, [
      fireAction(state.issue, run, "rereview"),
    ]);
  }
  return changed(state, { run, expired, claimed: false, deadline: now + START_DEADLINE_MS }, [
    fireAction(state.issue, run, "implement"),
  ]);
}

/**
 * 期限切れを判定する。期限が無いか、まだ来ていなければ何もしない（accepted が false）。
 * AI の番・外の番: 1 回めは同じ仕事の出し直し（回の番号を 1 つ上げる）。続けて 2 回めなら、人の番にして status:needs-human を写す。
 * 人の番（Pullfrog の指摘の直し待ち）: 番は変えずに期限を消し、status:needs-human を写す。
 */
export function expire(state: IssueState, now: number): Step {
  if (state.deadline === null || now < state.deadline) return unchanged(state);
  if (state.turn === "human") {
    return changed(state, { deadline: null }, [
      labelAction(state.issue, ["status:needs-human"], []),
    ]);
  }
  if (state.turn !== "ai" && state.turn !== "outside") return changed(state, { deadline: null });
  const expired = state.expired + 1;
  if (expired < MAX_EXPIRED) return reissue(state, now, expired);
  return changed(state, { turn: "human", claimed: false, deadline: null, expired }, [
    labelAction(state.issue, ["status:needs-human"], STOP_REMOVE_LABELS),
  ]);
}

/** いちばん近い期限（次のアラームの時刻）。期限を持つ Issue が無ければ null */
export function nextAlarm(states: readonly IssueState[]): number | null {
  let next: number | null = null;
  for (const state of states) {
    if (state.deadline !== null && (next === null || state.deadline < next)) next = state.deadline;
  }
  return next;
}
