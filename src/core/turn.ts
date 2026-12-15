import { AI_DEADLINE_MS, FIX_DEADLINE_MS, OUTSIDE_DEADLINE_MS } from "./rules.ts";
import { changed, moved, settle, statusAction, unchanged } from "./step.ts";
import type { IssueState, Step, TurnEvent } from "./types.ts";

type EventOf<K extends TurnEvent["type"]> = Extract<TurnEvent, { type: K }>;
type Handler<E extends TurnEvent> = (state: IssueState, event: E) => Step;
type Handlers = { [K in TurnEvent["type"]]: Handler<EventOf<K>> };

/** まだ番を持たない Issue の状態（人の番・期限なし。人が status:ready か refine:auto を付けるまで動かない。次の仕事は実装） */
export function initialState(issue: number): IssueState {
  return {
    issue,
    turn: "human",
    deadline: null,
    expired: 0,
    stalled: 0,
    run: 0,
    claimed: false,
    waitingSince: null,
    work: "implement",
  };
}

const isFixWait = (state: IssueState): boolean => state.turn === "human" && state.deadline !== null;

/**
 * 人が status:ready を付けた: 待ちの番にし、次の仕事を実装にする（整えを飛ばす）。
 * 整えの途中で付いたとき:
 * - 整えの待ち: 待ちの番のまま、仕事だけを実装に替える（待ち始めの時刻は変えず、並びの順を保つ）。
 * - 整えの回が起動を待っている（まだ取られていない）: その回をやめて、実装の待ちに戻す（回は関門で上がるので、古い回の起動は受け流す）。
 * - 整えの回を取った後: 何もしない（整えを最後まで進め、終わり方に従う。refined なら実装へ進む）。
 */
function onReady(state: IssueState, event: EventOf<"ready">): Step {
  if (state.work === "refine" && state.turn === "waiting") {
    return changed(state, { work: "implement" });
  }
  if (state.work === "refine" && state.turn === "ai" && !state.claimed) {
    return moved(state, {
      turn: "waiting",
      work: "implement",
      deadline: null,
      waitingSince: event.at,
    });
  }
  if (state.turn !== "human" || isFixWait(state)) return unchanged(state);
  return moved(state, {
    turn: "waiting",
    waitingSince: event.at,
    claimed: false,
    work: "implement",
  });
}

/** 人が status:ready を外した。整えの待ち・整えの回には効かない（整えを止めるのは refine:auto を外したとき） */
function onUnready(state: IssueState): Step {
  if (state.work === "refine") return unchanged(state);
  if (state.turn === "waiting") return moved(state, { turn: "human", waitingSince: null });
  if (state.turn === "ai" && !state.claimed) {
    return moved(state, { turn: "human", deadline: null });
  }
  return unchanged(state);
}

/**
 * 人が refine:auto を付けた（付けて Issue を開いたときも）: 整えの待ちにする。動くのは、status:ready と同じく人の番から
 * （直し待ちは除く）。status:ready が先に付いて実装の待ち・AI の番にあるときは何もしない（status:ready が勝つ）。
 */
function onRefine(state: IssueState, event: EventOf<"refine">): Step {
  if (state.turn !== "human" || isFixWait(state)) return unchanged(state);
  return moved(state, {
    turn: "waiting",
    waitingSince: event.at,
    claimed: false,
    work: "refine",
  });
}

/**
 * 人が refine:auto を外した: 整えの待ち・まだ取られていない整えの回なら、人の番に戻す（status:ready を外したときと同じ）。
 * 整えの回を取った後は何もしない（その回は最後まで進め、終わり方に従う）。実装の仕事には効かない。
 */
function onUnrefine(state: IssueState): Step {
  if (state.work !== "refine") return unchanged(state);
  if (state.turn === "waiting") return moved(state, { turn: "human", waitingSince: null });
  if (state.turn === "ai" && !state.claimed) {
    return moved(state, { turn: "human", deadline: null });
  }
  return unchanged(state);
}

/**
 * 回を取った。着手したので、続いた「着手しない」期限切れの回数（expired）を 0 に戻す（前の回が空振りでも、着手した回が
 * 後で黙ったときは、出し直す）。「着手した後に黙った」回数（stalled）は戻さない（取っては黙る輪を、2 回で人の番にする）。
 */
function onClaim(state: IssueState, event: EventOf<"claim">): Step {
  if (state.turn !== "ai" || state.claimed || event.run !== state.run) return unchanged(state);
  return changed(state, { claimed: true, deadline: event.at + AI_DEADLINE_MS, expired: 0 }, [
    statusAction(state.issue, "status:in-progress"),
  ]);
}

function onHeartbeat(state: IssueState, event: EventOf<"heartbeat">): Step {
  if (state.turn !== "ai" || !state.claimed || event.run !== state.run) return unchanged(state);
  const deadline = Math.max(state.deadline ?? 0, event.at + AI_DEADLINE_MS);
  return changed(state, { deadline });
}

/**
 * PR ができた・Ready にした: 外の番にする。外の番に移るのは、AI の番と外の番からだけ。
 * 待ちの番から移すと、関門を通らずに枠を使い、上限を超える。人の番（直し待ちを含む）から移すと、人が決める前に動く。
 * どちらも番を変えない（直し待ちの期限も残し、切れたら status:needs-human を写す）。
 */
function onPr(state: IssueState, event: { at: number }): Step {
  if (state.turn !== "ai" && state.turn !== "outside") return unchanged(state);
  // 整えの仕事は PR を作らない。整えの間に開いた PR では、番を動かさない
  if (state.work === "refine") return unchanged(state);
  return moved(state, {
    turn: "outside",
    deadline: event.at + OUTSIDE_DEADLINE_MS,
    claimed: false,
    waitingSince: null,
  });
}

function onCiFailed(state: IssueState, event: EventOf<"ci-failed">): Step {
  if (state.turn !== "outside") return unchanged(state);
  return moved(state, { turn: "ai", claimed: true, deadline: event.at + AI_DEADLINE_MS });
}

function onReviewChanges(state: IssueState, event: EventOf<"review-changes">): Step {
  if (state.turn !== "ai" && state.turn !== "outside") return unchanged(state);
  if (state.work === "refine") return unchanged(state);
  return moved(state, { turn: "human", claimed: false, deadline: event.at + FIX_DEADLINE_MS });
}

function onReviewPassed(state: IssueState, event: EventOf<"review-passed">): Step {
  if (state.turn !== "outside" && !isFixWait(state)) return unchanged(state);
  return moved(state, {
    turn: event.humanCheck ? "human" : "outside",
    claimed: false,
    deadline: null,
  });
}

function onBlocked(state: IssueState): Step {
  if (state.turn === "human") return unchanged(state);
  return moved(state, { turn: "human", claimed: false, deadline: null, waitingSince: null }, [
    statusAction(state.issue, "status:blocked-question"),
  ]);
}

function onFinished(state: IssueState): Step {
  return moved(state, { turn: "done", claimed: false, deadline: null, waitingSince: null });
}

const HANDLERS: Handlers = {
  ready: onReady,
  unready: onUnready,
  refine: onRefine,
  unrefine: onUnrefine,
  claim: onClaim,
  heartbeat: onHeartbeat,
  "pr-opened": onPr,
  "pr-ready": onPr,
  "ci-failed": onCiFailed,
  "review-changes": onReviewChanges,
  "review-passed": onReviewPassed,
  blocked: onBlocked,
  merged: onFinished,
  closed: onFinished,
};

/**
 * 今の状態と出来事から、次の状態とすることを決める。時刻は出来事の at だけを使い、同じ入力にはいつも同じ答えを返す。
 * 状態が変わらないとき（重複・終わった Issue・表に無い場面）は、accepted が false で、することも無い。
 * 待ちの番になった Issue を AI の番にするのは、関門（gate.ts の admit）が受け持つ。
 */
export function decide(state: IssueState, event: TurnEvent): Step {
  if (state.turn === "done") return unchanged(state);
  const handler = HANDLERS[event.type] as Handler<TurnEvent>;
  return settle(state, handler(state, event));
}
