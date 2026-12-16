import { AI_DEADLINE_MS, MAX_FIXES, OUTSIDE_DEADLINE_MS, START_DEADLINE_MS } from "./rules.ts";
import { LABELS } from "./labels.ts";
import {
  changed,
  doneLabelsAction,
  fireAction,
  moved,
  NOT_PASSED,
  settle,
  statusAction,
  toHuman,
  unchanged,
} from "./step.ts";
import type { IssueState, PrHead, Step, TurnEvent } from "./types.ts";

type EventOf<K extends TurnEvent["type"]> = Extract<TurnEvent, { type: K }>;
type Handler<E extends TurnEvent> = (state: IssueState, event: E) => Step;
type Handlers = { [K in TurnEvent["type"]]: Handler<EventOf<K>> };

/**
 * まだ番を持たない Issue の状態（人の番・期限なし。人が着手の合図（status:ready と implement:auto）をそろえるか、refine を付けるまで
 * 動かない。次の仕事は実装）
 */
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
    fixes: 0,
    ciSha: null,
    reviewSha: null,
    passed: false,
    expiredHuman: false,
  };
}

/** 前の決まり（#51 より前）で作った直し待ち（人の番で期限がある）。今の決まりは作らないが、台帳に残る行のために見分ける */
const isFixWait = (state: IssueState): boolean => state.turn === "human" && state.deadline !== null;

/**
 * 着手の合図がそろった（人が status:ready と implement:auto をそろえた。core/labels.ts の startSignal）: 待ちの番にし、
 * 次の仕事を実装にする（整えを飛ばす）。
 * 整えの途中で付いたとき:
 * - 整えの待ち: 待ちの番のまま、仕事だけを実装に替える（待ち始めの時刻は変えず、並びの順を保つ）。
 * - 整えの回が起動を待っている（まだ取られていない）: その回をやめて、実装の待ちに戻す（回は関門で上がるので、古い回の起動は受け流す）。
 * - 整えの回を取った後: 何もしない（整えを最後まで進め、終わり方に従う。refined なら実装へ進む）。
 * 直しの途中で人の番になった Issue（前の仕事が fix）では、直しの待ちにする（今ある PR の直しを続け、2 つめの PR を作らない。#66）。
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
    work: state.work === "fix" ? "fix" : "implement",
  });
}

/**
 * 着手の合図が崩れた（人が status:ready か implement:auto を外した・implement:interactive を付けた）。
 * 整えの待ち・整えの回には効かない（整えを止めるのは refine を外したとき）
 */
function onUnready(state: IssueState): Step {
  // 期限切れで係が人の番にした後に、人が AI に任せないと決めた（implement:interactive を付けた・implement:auto を外した）
  if (state.turn === "human") return humanTookOver(state);
  if (state.work === "refine") return unchanged(state);
  if (state.turn === "waiting") return moved(state, { turn: "human", waitingSince: null });
  if (state.turn === "ai" && !state.claimed) {
    return moved(state, { turn: "human", deadline: null });
  }
  return unchanged(state);
}

/**
 * 人が refine を付けた（付けて Issue を開いたときも）: 整えの待ちにする。動くのは、着手の合図と同じく人の番から
 * （直し待ちは除く）。合図が先にそろって実装の待ち・AI の番にあるときは何もしない（合図が勝つ）。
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
 * 人が refine を外した: 整えの待ち・まだ取られていない整えの回なら、人の番に戻す（status:ready を外したときと同じ）。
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
  // status:in-progress だけにする（整えの回なら、ここで refine も外れる。「回を取ったら係が外す」）
  return changed(state, { claimed: true, deadline: event.at + AI_DEADLINE_MS, expired: 0 }, [
    statusAction(state.issue, LABELS.inProgress),
  ]);
}

function onHeartbeat(state: IssueState, event: EventOf<"heartbeat">): Step {
  if (state.turn !== "ai" || !state.claimed || event.run !== state.run) return unchanged(state);
  const deadline = Math.max(state.deadline ?? 0, event.at + AI_DEADLINE_MS);
  return changed(state, { deadline });
}

/**
 * PR ができた・Ready にした: 外の番にする（レビューと CI を待ち直すので、通った commit と Approve 待ちの印は消す）。外の番に移るのは、AI の番と外の番からだけ。
 * 待ちの番から移すと、関門を通らずに枠を使い、上限を超える。人の番（直し待ちを含む）から移すと、人が決める前に動く。
 * どちらも番を変えない（直し待ちの期限も残し、切れたら needs:help を写す）。
 */
function onPr(state: IssueState, event: { at: number }): Step {
  if (state.turn !== "ai" && state.turn !== "outside") return unchanged(state);
  // 整えの仕事は PR を作らない。整えの間に開いた PR では、番を動かさない。
  // 直しの回は、自分の終わり（/done の fixed）で外の番に戻す。直しの間の PR の出来事では、番を動かさない
  if (state.turn === "ai" && (state.work === "refine" || state.work === "fix")) {
    return unchanged(state);
  }
  return moved(state, {
    turn: "outside",
    deadline: event.at + OUTSIDE_DEADLINE_MS,
    claimed: false,
    waitingSince: null,
    ...NOT_PASSED,
  });
}

/**
 * PR を Ready にした。Approve 待ち（頭の commit で両方が通り、指揮が Ready を頼んだ後）なら何もしない
 * （指揮が自分で Ready にした `ready_for_review` が戻ってきた。commit は変わらず、CI も流れ直さないので、待ち直すものが無い。
 * 人も係も同じアカウントで動くので、送り手では見分けない。Issue #70）。ほかは PR ができたときと同じ。
 */
function onPrReady(state: IssueState, event: EventOf<"pr-ready">): Step {
  if (state.turn === "outside" && state.passed) return unchanged(state);
  return onPr(state, event);
}

/**
 * 外の番で、PR が通らなかった（CI のチェックの失敗・Pullfrog の合否の失敗・変更を求めるレビュー）: 直す。
 * 直しの回数（fixes）が上限（MAX_FIXES）未満なら、AI の番にして仕事を fix にし、回を 1 つ上げて Routine の起動を頼む
 * （関門は通さない。外の番は枠を使わないので、作業中が 1 つ増え、人ごとの上限を一時的に超えることがある。Issue #125）。
 * 上限に達していれば、人の番にして needs:help を写す（前の仕事は fix。人が外すと、今ある PR の直しから続ける）。
 * 外の番でなければ何もしない（直しの AI の番の間に届いた、もう 1 つの失敗は、その回の直しが読む）。
 * Ready にした後（Approve 待ち）の失敗・変更を求めるレビューも同じに直す（draft には戻さない。Approve 待ちを出る）。古い commit の失敗は、出来事に直すときに捨てている（github.ts）。
 */
function onNotPassed(state: IssueState, event: { at: number }): Step {
  if (state.turn !== "outside") return unchanged(state);
  if (state.fixes >= MAX_FIXES) return toHuman(state, LABELS.help);
  const run = state.run + 1;
  return moved(
    state,
    {
      turn: "ai",
      work: "fix",
      run,
      fixes: state.fixes + 1,
      claimed: false,
      deadline: event.at + START_DEADLINE_MS,
      waitingSince: null,
      ...NOT_PASSED,
    },
    [fireAction(state.issue, run, "fix")],
  );
}

/** 期限切れで係が人の番にした Issue か（この間にチェックが両方通ったら、係が Approve 待ちに戻す。Issue #122） */
const expiredHuman = (state: IssueState): boolean =>
  state.turn === "human" && state.expiredHuman && !isFixWait(state);

/**
 * 外の番で、PR の頭の commit で CI（check）か Pullfrog の合否（pullfrog-approval）が通った。通った commit を覚え、
 * 両方が同じ commit で通ったら、PR を Ready にする（ready を頼む）。外の番のまま、Approve 待ちの印（passed）を付ける
 * （Issue #122。期限は付けない。人の Approve を待つ間は、期限で人の番にしない。新しい失敗・変更を求めるレビューが来たら直しに
 * 戻し、マージで終わる）。もう Approve 待ちなら何もしない（Ready も頼み直さない）。
 * 期限切れで係が人の番にした Issue（expiredHuman）でも同じに覚え、両方が同じ commit で通ったら、人がラベルを外さなくても
 * needs:help を外して（番のラベルを status:in-progress に戻す）、外の番の Approve 待ちに戻す（Issue #122）。
 */
function onCheckPassed(state: IssueState, head: PrHead, kind: "ci" | "review"): Step {
  const returning = expiredHuman(state);
  if ((state.turn !== "outside" || state.passed) && !returning) return unchanged(state);
  const ciSha = kind === "ci" ? head.sha : state.ciSha;
  const reviewSha = kind === "review" ? head.sha : state.reviewSha;
  if (ciSha !== reviewSha) return changed(state, { ciSha, reviewSha });
  const ready = { type: "ready" as const, issue: state.issue, pr: head.pr, sha: head.sha };
  if (returning) {
    return moved(
      state,
      { turn: "outside", claimed: false, deadline: null, ciSha, reviewSha, passed: true },
      [statusAction(state.issue, LABELS.inProgress), ready],
    );
  }
  return changed(state, { ciSha, reviewSha, passed: true, deadline: null }, [ready]);
}

function onCiPassed(state: IssueState, event: EventOf<"ci-passed">): Step {
  return onCheckPassed(state, event.head, "ci");
}

/**
 * Pullfrog の合否が通った。人が確かめる PR なら人の番にする（期限なし）。
 * そうでなければ、通った commit を覚え、CI も同じ commit で通っていれば Ready にする（onCheckPassed）。commit の分からない
 * 知らせ（head が無い）では、何もしない（どの commit で通ったか分からないので、Ready にしない）。
 * 前の決まりの直し待ち（古い行）で通ったときは、外の番に戻し、CI と合否を待ち直す（外の番の期限）。
 * 期限切れで係が人の番にした Issue では、外の番と同じに覚える（onCheckPassed。両方が通ったら Approve 待ちに戻す）。
 */
function onReviewPassed(state: IssueState, event: EventOf<"review-passed">): Step {
  if (expiredHuman(state)) {
    return event.head && !event.humanCheck
      ? onCheckPassed(state, event.head, "review")
      : unchanged(state);
  }
  if (state.turn !== "outside" && !isFixWait(state)) return unchanged(state);
  if (event.humanCheck) {
    return moved(state, { turn: "human", claimed: false, deadline: null, ...NOT_PASSED });
  }
  if (isFixWait(state)) {
    return moved(state, {
      turn: "outside",
      claimed: false,
      deadline: event.at + OUTSIDE_DEADLINE_MS,
      ...NOT_PASSED,
    });
  }
  return event.head ? onCheckPassed(state, event.head, "review") : unchanged(state);
}

/** 人の番にして needs:help を写す（期限なし。通った commit と Approve 待ちの印も消す。外の番からなら前の仕事は fix） */
function toNeedsHuman(state: IssueState): Step {
  return toHuman(state, LABELS.help);
}

/**
 * 外の番で、CI か Pullfrog の合否のチェックが、取り消し（cancelled）か人の承認待ち（action_required）で終わった: 人の番にする。
 * コードを直しても同じ commit で流し直されないので、直す仕事は起動しない。外の番でなければ何もしない
 * （直しの AI の番の間なら、直しの回が新しい commit を送り、チェックが流れ直す）。
 */
function onCheckHalted(state: IssueState): Step {
  return state.turn === "outside" ? toNeedsHuman(state) : unchanged(state);
}

/**
 * PR がマージされずに閉じた: 外の番か、直しの AI の番なら、人の番にする（閉じた PR に、レビューの起こし直しも直しも起動しない）。
 * 実装・整えの AI の番・待ちの番・人の番では何もしない（実装の回は、新しい PR を作りうる。前の回の PR を人が閉じたときなど）。
 * PR が無くなったので、前の仕事は implement にする（人が needs:help を外すと、実装からやり直して新しい PR を作る）。
 * 人の番・待ちの番（前の仕事・次の仕事が fix）の間に閉じたときも、仕事だけを implement に替える（番はそのまま。ラベルは写さない。
 * 閉じた PR に直しを起動しないため。前の決まりの直し待ち（期限のある人の番）は除く）。
 */
function onPrClosed(state: IssueState): Step {
  const idle = (state.turn === "human" && !isFixWait(state)) || state.turn === "waiting";
  if (idle && state.work === "fix") return changed(state, { work: "implement" });
  const fixing = state.turn === "ai" && state.work === "fix";
  if (state.turn !== "outside" && !fixing) return unchanged(state);
  return toHuman(state, LABELS.help, "implement");
}

/**
 * 指揮が頼んだ「PR を Ready にする」書き込みを、受け手があきらめた: Approve 待ち（passed）で、頼んだ commit が今の通った commit なら、
 * 人の番にする（Mergify は draft を入れないので、待ってもマージされない。人に渡す）。
 * もう別の commit を待っている・Approve 待ちでないなら、古い知らせなので何もしない。
 */
function onReadyFailed(state: IssueState, event: EventOf<"ready-failed">): Step {
  if (state.turn !== "outside" || !state.passed || state.ciSha !== event.sha) {
    return unchanged(state);
  }
  return toNeedsHuman(state);
}

/**
 * 人が人の番を引き取った: 期限切れで係が人の番にした印（expiredHuman）を消す（Issue #122。人が付けた needs:* は、チェックが通っても
 * 係が外さない）。印が無ければ何もしない
 */
function humanTookOver(state: IssueState): Step {
  return state.expiredHuman ? changed(state, { expiredHuman: false }) : unchanged(state);
}

/**
 * 確認事項で止まった（仕事が blocked で終えた・人が needs:answer を付けた）: 人の番にして needs:answer を写す。
 * もう人の番なら、番は変えない（期限切れで係が人の番にした印は消す。humanTookOver）
 */
function onBlocked(state: IssueState): Step {
  if (state.turn === "human") return humanTookOver(state);
  return toHuman(state, LABELS.answer);
}

/**
 * 人が needs:help を付けた: 待ちの番・まだ取られていない回なら、人の番に戻す（どの仕事でも。ラベルは写さない。人が付けたものが残る）。
 * 回を取った後・外の番では何もしない（その回は最後まで進める。止めたいときは needs:answer を付ける）。
 * 人の番なら、期限切れで係が人の番にした印を消す（humanTookOver。人が付け直した needs:help は、チェックが通っても外さない）。
 */
function onHold(state: IssueState): Step {
  if (state.turn === "human") return humanTookOver(state);
  if (state.turn === "waiting") return moved(state, { turn: "human", waitingSince: null });
  if (state.turn === "ai" && !state.claimed) {
    return moved(state, { turn: "human", deadline: null });
  }
  return unchanged(state);
}

/**
 * 人が人の番のラベル（needs:answer・needs:help）を外した（もう残っていない）: 前の仕事の待ちに戻す（人の番の出口。#61）。
 * - 整えの途中（前の仕事が refine）: 整えの待ちにし、refine を写す（整えの回を取ったときに外したので、付け直す）。
 * - 実装・直しの途中（implement・fix）: implement:auto があり implement:interactive が無ければ、その仕事の待ちにし、status:ready を写す
 *   （直しは、新しい PR を作らず、今ある PR の直しとして起動する）。無ければ何もしない（人が AI に任せないと決めた）。
 * - まだ一度も着手していない: 着手の合図がそろっていれば（needs:* だけが邪魔をしていた）、実装の待ちにする（合図のラベルは人が付けたもの）。
 * - 整えの途中でも、着手の合図がそろっていれば、実装の待ちにする（合図と refine の両方があれば合図が勝つ、と同じ。
 *   人が合図をそろえるのと needs:* を外すのと、どちらが先でも同じ結果にする）。
 * 人の番でないとき・前の決まりの直し待ち（期限のある人の番）では何もしない。
 */
function onResume(state: IssueState, event: EventOf<"resume">): Step {
  if (state.turn !== "human" || isFixWait(state)) return unchanged(state);
  const wait = { turn: "waiting" as const, waitingSince: event.at, claimed: false, deadline: null };
  if (state.run === 0) {
    return event.ready && event.auto
      ? moved(state, { ...wait, work: "implement" })
      : unchanged(state);
  }
  if (state.work === "refine") {
    if (event.ready && event.auto) return moved(state, { ...wait, work: "implement" });
    return moved(state, wait, [statusAction(state.issue, LABELS.refine)]);
  }
  // implement:auto が無いまま外した: 人が AI に任せないと決めたので、期限切れで係が人の番にした印も消す（humanTookOver）
  if (!event.auto) return humanTookOver(state);
  return moved(state, wait, [statusAction(state.issue, LABELS.ready)]);
}

/**
 * マージされた・Issue が閉じた: 終わりの番にし、番のラベル（status:ready・status:in-progress・needs:answer・needs:help・
 * refine と旧ラベル）を外す写しを出す（Issue #97。終わった Issue に、人の番などのラベルを残さない）
 */
function onFinished(state: IssueState): Step {
  return moved(
    state,
    {
      turn: "done",
      claimed: false,
      deadline: null,
      waitingSince: null,
      ...NOT_PASSED,
    },
    [doneLabelsAction(state.issue)],
  );
}

const HANDLERS: Handlers = {
  ready: onReady,
  unready: onUnready,
  refine: onRefine,
  unrefine: onUnrefine,
  claim: onClaim,
  heartbeat: onHeartbeat,
  "pr-opened": onPr,
  "pr-ready": onPrReady,
  "ci-failed": onNotPassed,
  "ci-passed": onCiPassed,
  "review-changes": onNotPassed,
  "review-passed": onReviewPassed,
  "check-halted": onCheckHalted,
  "pr-closed": onPrClosed,
  "ready-failed": onReadyFailed,
  blocked: onBlocked,
  hold: onHold,
  resume: onResume,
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
