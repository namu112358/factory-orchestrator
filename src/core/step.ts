import { patchState, TURN_OF, type Patch } from "./phase.ts";
import { STATUS_LABELS } from "./rules.ts";
import type {
  Action,
  CommentNote,
  HoldReason,
  IssueState,
  Job,
  StatusLabel,
  Step,
  Work,
} from "./types.ts";

/** 外の番を待ち直すとき・外の番を出るときに戻す値。通った commit を消す（Approve 待ちは、名前のある状態を替えて出る） */
export const NOT_PASSED = { ciSha: null, reviewSha: null, pr: null } as const;

/** 状態を変えない答え */
export function unchanged(state: IssueState): Step {
  return { state, actions: [], accepted: false };
}

/** 状態を変える答え。続いた期限切れの回数は、next で渡したときだけ変わる */
export function changed(state: IssueState, next: Patch, actions: Action[] = []): Step {
  return { state: patchState(state, next), actions, accepted: true };
}

/**
 * 出来事で番を移す答え。番が変わったら、続いた期限切れの回数（expired・stalled）を 0 に戻す
 * （人待ちの理由は、人待ちに入るときに渡す。係が期限切れで人の番にするのは deadline.ts の expire だけで、そこで expired にする）
 */
export function moved(state: IssueState, next: Patch, actions: Action[] = []): Step {
  const turnChanged = next.phase !== undefined && TURN_OF[next.phase] !== state.turn;
  return changed(
    state,
    {
      ...next,
      expired: turnChanged ? 0 : state.expired,
      stalled: turnChanged ? 0 : state.stalled,
    },
    actions,
  );
}

/**
 * 番のラベルを、label の 1 つにする（ほかの番のラベルと旧ラベルはすべて外す。rules.ts の STATUS_LABELS）。
 * also は、一緒に付けるラベル（整え終えたときの implement:auto・implement:interactive）。外すものには入れない
 */
export function statusAction(issue: number, label: StatusLabel, also: StatusLabel[] = []): Action {
  return {
    type: "label",
    issue,
    add: [label, ...also],
    remove: STATUS_LABELS.filter((l) => l !== label && !also.includes(l)),
  };
}

/**
 * 終わった Issue（番が done）から、番のラベルをすべて外す（Issue #97。rules.ts の STATUS_LABELS。旧ラベルと refine も外す）。
 * 付けるものは無い。implement:auto・implement:interactive は、どう作ったかの記録として残す（外さない）。
 * 受け手は、付いているラベルを読んでから、まだ付いているものだけを外す
 */
export function doneLabelsAction(issue: number): Action {
  return { type: "label", issue, add: [], remove: [...STATUS_LABELS] };
}

/**
 * 人の番にするときに残す「前の仕事」（人が needs:* を外したときに戻す待ち）。
 * 外の番からなら fix（今ある PR の直しとして起動し、新しい PR を作らない）。ほかは今の仕事のまま
 */
export function humanWork(state: IssueState): Work {
  return state.turn === "outside" ? "fix" : state.work;
}

/**
 * 人待ちにして、人の番のラベル（needs:answer・needs:help）を写す（期限なし）。
 * hold は人待ちの理由（出口の名前。core/hold.ts の表で、戻る条件を決める）。
 * 通った commit は、passed が "all" なら、両方が同じ commit で通っていても残す（Ready の書き込みの失敗。PR は通っているので、
 * 人が needs:* を外したら Approve 待ちに戻して Ready を頼み直す）。"keep" なら、片方だけ通っている（両方が同じ commit でない）なら残す（Issue #126。人が流し直して、もう片方が同じ commit で
 * 通ったら、係が Approve 待ちに戻す）。両方が同じ commit で通っている（Approve 待ちから出た）・passed が "clear"（頭の commit が
 * 通らなかった・PR が閉じた）なら消す（古い commit で戻さない）
 */
export function toHuman(
  state: IssueState,
  label: StatusLabel,
  hold: HoldReason,
  work: Work = humanWork(state),
  passed: "all" | "keep" | "clear" = "keep",
): Step {
  const keep = passed === "all" || (passed === "keep" && state.ciSha !== state.reviewSha);
  return moved(
    state,
    {
      phase: "human",
      hold,
      deadline: null,
      waitingSince: null,
      work,
      ...(keep ? {} : NOT_PASSED),
    },
    [statusAction(state.issue, label)],
  );
}

/** Issue にコメントを書く（Issue #126 の R7） */
export function commentAction(issue: number, note: CommentNote): Action {
  return { type: "comment", issue, note };
}

/** Routine の起動を頼む */
export function fireAction(issue: number, run: number, job: Job): Action {
  return { type: "fire", issue, run, job };
}

/** 2 つの状態が同じか */
export function sameState(a: IssueState, b: IssueState): boolean {
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
  return [...keys].every((key) => ra[key] === rb[key]);
}

/** 状態が変わらなかった答えは、することも出さない（同じ出来事を 2 回受けたときに、2 回めを何もしない形にそろえる） */
export function settle(before: IssueState, step: Step): Step {
  return sameState(before, step.state) ? unchanged(before) : step;
}
