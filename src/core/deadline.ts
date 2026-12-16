import { MAX_EXPIRED, OUTSIDE_DEADLINE_MS, START_DEADLINE_MS } from "./rules.ts";
import { LABELS } from "./labels.ts";
import { changed, fireAction, humanWork, statusAction, unchanged } from "./step.ts";
import type { IssueState, Step } from "./types.ts";

type Counts = { expired: number; stalled: number };

function reissue(state: IssueState, now: number, counts: Counts): Step {
  const run = state.run + 1;
  if (state.turn === "outside") {
    return changed(state, { run, ...counts, deadline: now + OUTSIDE_DEADLINE_MS }, [
      fireAction(state.issue, run, "rereview"),
    ]);
  }
  return changed(state, { run, ...counts, claimed: false, deadline: now + START_DEADLINE_MS }, [
    fireAction(state.issue, run, state.work),
  ]);
}

/**
 * 期限切れを判定する。期限が無いか、まだ来ていなければ何もしない（accepted が false）。
 * Approve 待ち（外の番で passed）: 期限を持たない（Issue #122）。前の決まりのマージ待ちの期限が台帳に残っていれば、消すだけ
 * （人の番にしない。ラベルも写さない）。
 * AI の番・外の番: 同じ仕事の出し直し（回の番号を 1 つ上げる。AI の番は台帳の次の仕事＝整え・実装・直し、外の番はレビューの起こし直し）。期限切れは 2 つに分けて数える:
 * - 着手した後に黙った（AI の番で回を取った後の期限）: stalled。回を取っても 0 に戻らない。
 * - 着手しない（着手までの期限・外の番の期限）: expired。回を取ると 0 に戻る。
 * どちらかが続けて MAX_EXPIRED 回になったら、人の番にして needs:help を写す（前の仕事は、AI の番なら今の仕事・外の番なら fix）。
 * 外の番で、Pullfrog の合否がもう通っている（reviewSha がある。待っているのは CI）ときは、レビューの起こし直しは無駄なので起動せず、
 * すぐに人の番にする（Issue #122）。
 * 期限切れで人の番にしたときは、印（expiredHuman）を付け、通った commit（ciSha・reviewSha）を残す。その後に PR の頭の commit で
 * 両方が通ったら、係が Approve 待ちに戻す（turn.ts）。
 * 人の番（前の決まりで作った、Pullfrog の指摘の直し待ちの古い行）: 番は変えずに期限を消し、needs:help を写す。
 */
export function expire(state: IssueState, now: number): Step {
  if (state.deadline === null || now < state.deadline) return unchanged(state);
  if (state.turn === "human") {
    return changed(state, { deadline: null }, [statusAction(state.issue, LABELS.help)]);
  }
  if (state.turn === "outside" && state.passed) return changed(state, { deadline: null });
  if (state.turn !== "ai" && state.turn !== "outside") return changed(state, { deadline: null });
  const toHuman = {
    turn: "human" as const,
    claimed: false,
    deadline: null,
    waitingSince: null,
    work: humanWork(state),
    expiredHuman: true,
  };
  const working = state.turn === "ai" && state.claimed;
  const counts = {
    expired: working ? state.expired : state.expired + 1,
    stalled: working ? state.stalled + 1 : state.stalled,
  };
  const uselessRereview = state.turn === "outside" && state.reviewSha !== null;
  if (counts.expired < MAX_EXPIRED && counts.stalled < MAX_EXPIRED && !uselessRereview) {
    return reissue(state, now, counts);
  }
  return changed(state, { ...toHuman, ...counts }, [statusAction(state.issue, LABELS.help)]);
}

/** いちばん近い期限（次のアラームの時刻）。期限を持つ Issue が無ければ null */
export function nextAlarm(states: readonly IssueState[]): number | null {
  let next: number | null = null;
  for (const state of states) {
    if (state.deadline !== null && (next === null || state.deadline < next)) next = state.deadline;
  }
  return next;
}
