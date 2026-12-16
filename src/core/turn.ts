import { AI_DEADLINE_MS, MAX_FIXES, OUTSIDE_DEADLINE_MS, START_DEADLINE_MS } from "./rules.ts";
import { LABELS } from "./labels.ts";
import { holdRule, returnsOnPass, tracksChecks } from "./hold.ts";
import {
  changed,
  commentAction,
  doneLabelsAction,
  humanWork,
  fireAction,
  moved,
  NOT_PASSED,
  settle,
  statusAction,
  toHuman,
  unchanged,
} from "./step.ts";
import type { CommentNote, HoldReason, IssueState, PrHead, Step, TurnEvent } from "./types.ts";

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
    phase: "human",
    hold: "signal",
    deadline: null,
    expired: 0,
    stalled: 0,
    run: 0,
    waitingSince: null,
    work: "implement",
    fixes: 0,
    ciSha: null,
    reviewSha: null,
    pr: null,
    reopenedAt: null,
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
  if (state.work === "refine" && state.phase === "starting") {
    return moved(state, {
      phase: "waiting",
      work: "implement",
      deadline: null,
      waitingSince: event.at,
    });
  }
  if (state.turn !== "human" || isFixWait(state)) return unchanged(state);
  return leaveHuman(
    { ...state, work: state.work === "fix" ? "fix" : "implement" },
    event.at,
    [],
    event.head,
  );
}

/** PR の頭の commit で、CI と Pullfrog の合否の両方が通っているか（覚えている通った commit が同じで、PR が分かる） */
const passing = (state: IssueState): boolean =>
  state.ciSha !== null && state.ciSha === state.reviewSha && state.pr !== null;

/**
 * 人待ちを出て、自動の流れに戻る（Issue #126）。行き先は、前の仕事ではなく PR の今の事実で決める。
 * - 今ある PR の直しの途中（前の仕事が fix）で、覚えた通った commit（両方が同じ commit で通った）が PR の今の頭 head と同じ:
 *   Approve 待ち（status:in-progress を写し、PR を Ready にする。直すものの無い直しの回を起動しない。R3）。head が分からなければ、
 *   覚えた commit で頼む（受け手が頭を確かめる）
 * - 通った commit が今の頭と違う（人が後から push した）: レビュー待ち（外の番の期限。新しい頭のチェックを待つ）
 * - ほか: 前の仕事の待ち（直し・実装。待ち始めは今）。waitLabels は、待ちに戻すときに写すラベル
 */
function leaveHuman(
  state: IssueState,
  at: number,
  waitLabels: ReturnType<typeof statusAction>[],
  head?: string | null,
): Step {
  if (state.work === "fix" && passing(state) && state.pr !== null && state.ciSha !== null) {
    if (head !== undefined && head !== null && head !== state.ciSha) {
      return moved(
        state,
        {
          phase: "reviewing",
          deadline: at + OUTSIDE_DEADLINE_MS,
          waitingSince: null,
          ...NOT_PASSED,
        },
        [statusAction(state.issue, LABELS.inProgress)],
      );
    }
    const ready = { type: "ready" as const, issue: state.issue, pr: state.pr, sha: state.ciSha };
    return moved(state, { phase: "approval", deadline: null, waitingSince: null }, [
      statusAction(state.issue, LABELS.inProgress),
      ready,
    ]);
  }
  return moved(
    state,
    { phase: "waiting", waitingSince: at, deadline: null, work: state.work },
    waitLabels,
  );
}

/**
 * 着手の合図が崩れた（人が status:ready か implement:auto を外した・implement:interactive を付けた）。
 * 整えの待ち・整えの回には効かない（整えを止めるのは refine を外したとき）
 */
function onUnready(state: IssueState): Step {
  // 期限切れで係が人の番にした後に、人が AI に任せないと決めた（implement:interactive を付けた・implement:auto を外した）
  if (state.turn === "human") return humanTookOver(state, "signal", "system");
  if (state.work === "refine") return unchanged(state);
  if (state.phase === "waiting") {
    return moved(state, { phase: "human", hold: "signal", waitingSince: null });
  }
  if (state.phase === "starting") {
    return moved(state, { phase: "human", hold: "signal", deadline: null });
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
    phase: "waiting",
    waitingSince: event.at,
    work: "refine",
  });
}

/**
 * 人が refine を外した: 整えの待ち・まだ取られていない整えの回なら、人の番に戻す（status:ready を外したときと同じ）。
 * 整えの回を取った後は何もしない（その回は最後まで進め、終わり方に従う）。実装の仕事には効かない。
 */
function onUnrefine(state: IssueState): Step {
  if (state.work !== "refine") return unchanged(state);
  if (state.phase === "waiting") {
    return moved(state, { phase: "human", hold: "signal", waitingSince: null });
  }
  if (state.phase === "starting") {
    return moved(state, { phase: "human", hold: "signal", deadline: null });
  }
  return unchanged(state);
}

/**
 * 回を取った。着手したので、続いた「着手しない」期限切れの回数（expired）を 0 に戻す（前の回が空振りでも、着手した回が
 * 後で黙ったときは、出し直す）。「着手した後に黙った」回数（stalled）は戻さない（取っては黙る輪を、2 回で人の番にする）。
 */
function onClaim(state: IssueState, event: EventOf<"claim">): Step {
  if (state.phase !== "starting" || event.run !== state.run) return unchanged(state);
  // status:in-progress だけにする（整えの回なら、ここで refine も外れる。「回を取ったら係が外す」）
  return changed(state, { phase: "working", deadline: event.at + AI_DEADLINE_MS, expired: 0 }, [
    statusAction(state.issue, LABELS.inProgress),
  ]);
}

function onHeartbeat(state: IssueState, event: EventOf<"heartbeat">): Step {
  if (state.phase !== "working" || event.run !== state.run) return unchanged(state);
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
    phase: "reviewing",
    deadline: event.at + OUTSIDE_DEADLINE_MS,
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
  if (state.phase === "approval") return unchanged(state);
  return onPr(state, event);
}

/**
 * 外の番で、PR が通らなかった（CI のチェックの失敗・Pullfrog の合否の失敗・変更を求めるレビュー）: 直す。
 * 直しの回数（fixes）が上限（MAX_FIXES）未満なら、AI の番にして仕事を fix にし、回を 1 つ上げて Routine の起動を頼む
 * （関門は通さない。外の番も AI の番も同じ枠を使うので、枠の数は変わらない）。
 * 上限に達していれば、人の番にして needs:help を写す（前の仕事は fix。人が外すと、今ある PR の直しから続ける）。
 * 外の番でなければ何もしない（直しの AI の番の間に届いた、もう 1 つの失敗は、その回の直しが読む）。
 * Ready にした後（Approve 待ち）の失敗・変更を求めるレビューも同じに直す（draft には戻さない。Approve 待ちを出る）。古い commit の失敗は、出来事に直すときに捨てている（github.ts）。
 */
function onNotPassed(state: IssueState, event: { at: number }): Step {
  // 人が確かめる PR（Pullfrog の判定）は、Approve 待ちと同じに直しへ進める（Issue #126 の R4）
  const humanCheck = state.phase === "human" && state.hold === "human-check";
  // ほかの人待ち: 頭の commit が通らなかったので、覚えている通った commit を消す（古い commit で Approve 待ちに戻さない）
  if (state.phase === "human" && !humanCheck) {
    return tracksChecks(state) ? changed(state, NOT_PASSED) : unchanged(state);
  }
  if (state.turn !== "outside" && !humanCheck) return unchanged(state);
  if (state.fixes >= MAX_FIXES) {
    return toHuman(state, LABELS.help, "fix-limit", "fix", "clear");
  }
  const run = state.run + 1;
  return moved(
    state,
    {
      phase: "starting",
      work: "fix",
      run,
      fixes: state.fixes + 1,
      deadline: event.at + START_DEADLINE_MS,
      waitingSince: null,
      ...NOT_PASSED,
    },
    [fireAction(state.issue, run, "fix")],
  );
}

/**
 * 外の番で、PR の頭の commit で CI（check）か Pullfrog の合否（pullfrog-approval）が通った。通った commit を覚え、
 * 両方が同じ commit で通ったら、PR を Ready にする（ready を頼む）。外の番のまま、Approve 待ちの印（passed）を付ける
 * （Issue #122。期限は付けない。人の Approve を待つ間は、期限で人の番にしない。新しい失敗・変更を求めるレビューが来たら直しに
 * 戻し、マージで終わる）。もう Approve 待ちなら何もしない（Ready も頼み直さない）。
 * 期限切れで係が人の番にした Issue（expiredHuman）でも同じに覚え、両方が同じ commit で通ったら、人がラベルを外さなくても
 * needs:help を外して（番のラベルを status:in-progress に戻す）、外の番の Approve 待ちに戻す（Issue #122）。
 */
function onCheckPassed(state: IssueState, head: PrHead, kind: "ci" | "review"): Step {
  const returning = returnsOnPass(state);
  const tracking = tracksChecks(state);
  if (state.phase !== "reviewing" && !tracking) return unchanged(state);
  const ciSha = kind === "ci" ? head.sha : state.ciSha;
  const reviewSha = kind === "review" ? head.sha : state.reviewSha;
  const pr = head.pr;
  // 人が止めた人待ちでは、通った commit を覚えるだけ（人が needs:* を外したときに、Approve 待ちへ戻す。leaveHuman）
  if (ciSha !== reviewSha || (state.phase === "human" && !returning)) {
    return changed(state, { ciSha, reviewSha, pr });
  }
  const ready = { type: "ready" as const, issue: state.issue, pr: head.pr, sha: head.sha };
  if (returning) {
    return moved(state, { phase: "approval", deadline: null, ciSha, reviewSha, pr }, [
      statusAction(state.issue, LABELS.inProgress),
      ready,
    ]);
  }
  return changed(state, { phase: "approval", ciSha, reviewSha, pr, deadline: null }, [ready]);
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
  if (tracksChecks(state)) {
    return event.head && !event.humanCheck
      ? onCheckPassed(state, event.head, "review")
      : unchanged(state);
  }
  if (state.turn !== "outside" && !isFixWait(state)) return unchanged(state);
  if (event.humanCheck) {
    // 今ある PR の直しとして続ける（仕事を fix にする。人が needs:* を外しても、2 つめの PR を作らない）
    return moved(state, {
      phase: "human",
      hold: "human-check",
      deadline: null,
      work: humanWork(state),
      ...NOT_PASSED,
    });
  }
  if (isFixWait(state)) {
    return moved(state, {
      phase: "reviewing",
      deadline: event.at + OUTSIDE_DEADLINE_MS,
      ...NOT_PASSED,
    });
  }
  return event.head ? onCheckPassed(state, event.head, "review") : unchanged(state);
}

/** 人の番にして needs:help を写す（期限なし。通った commit も消す。外の番からなら前の仕事は fix） */
function toNeedsHuman(state: IssueState, hold: HoldReason): Step {
  return toHuman(state, LABELS.help, hold);
}

/**
 * 外の番で、CI か Pullfrog の合否のチェックが、取り消し（cancelled）か人の承認待ち（action_required）で終わった: 人の番にする。
 * コードを直しても同じ commit で流し直されないので、直す仕事は起動しない。外の番でなければ何もしない
 * （直しの AI の番の間なら、直しの回が新しい commit を送り、チェックが流れ直す）。
 */
function onCheckHalted(state: IssueState): Step {
  return state.turn === "outside" ? toNeedsHuman(state, "halted") : unchanged(state);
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
  return toHuman(state, LABELS.help, "pr-closed", "implement", "clear");
}

/**
 * 指揮が頼んだ「PR を Ready にする」書き込みを、受け手があきらめた: Approve 待ち（passed）で、頼んだ commit が今の通った commit なら、
 * 人の番にする（Mergify は draft を入れないので、待ってもマージされない。人に渡す）。
 * もう別の commit を待っている・Approve 待ちでないなら、古い知らせなので何もしない。
 */
function onReadyFailed(state: IssueState, event: EventOf<"ready-failed">): Step {
  if (state.phase !== "approval" || state.ciSha !== event.sha) return unchanged(state);
  // 頭の commit で両方が通ったまま（PR は通っている）なので、通った commit と PR を覚えておく（Issue #126 の R3。
  // 人が needs:* を外したら、直しの回を起動せずに Approve 待ちに戻し、Ready を頼み直す）
  return toHuman(state, LABELS.help, "ready-failed");
}

/**
 * 人が人の番を引き取った: 人待ちの理由を、人の理由 hold に替える（Issue #122・#126。人が付けた needs:* は、チェックが通っても
 * 係が外さない）。from が "system" なら係が出した人待ち（core/hold.ts の by）だけを、"any" なら人の理由（answer・held）でない
 * 人待ちを替える（問いで止まった answer は、needs:help を足しても answer のまま）。替えるものが無ければ何もしない
 */
function humanTookOver(state: IssueState, hold: HoldReason, from: "system" | "any"): Step {
  if (state.phase !== "human" || state.hold === hold) return unchanged(state);
  const rule = holdRule(state.hold);
  const takes = from === "system" ? rule.by === "system" : state.hold !== "answer";
  return takes ? changed(state, { phase: "human", hold }) : unchanged(state);
}

/**
 * 確認事項で止まった（仕事が blocked で終えた・人が needs:answer を付けた）: 人の番にして needs:answer を写す。
 * もう人の番なら、番は変えない（期限切れで係が人の番にした印は消す。humanTookOver）
 */
function onBlocked(state: IssueState): Step {
  if (state.turn === "human") return humanTookOver(state, "answer", "any");
  return toHuman(state, LABELS.answer, "answer");
}

/**
 * 人が needs:help を付けた: 待ちの番・まだ取られていない回なら、人の番に戻す（どの仕事でも。ラベルは写さない。人が付けたものが残る）。
 * 回を取った後・外の番では何もしない（その回は最後まで進める。止めたいときは needs:answer を付ける）。
 * 人の番なら、期限切れで係が人の番にした印を消す（humanTookOver。人が付け直した needs:help は、チェックが通っても外さない）。
 */
function onHold(state: IssueState): Step {
  if (state.turn === "human") return humanTookOver(state, "held", "any");
  if (state.phase === "waiting") {
    return moved(state, { phase: "human", hold: "held", waitingSince: null });
  }
  if (state.phase === "starting") {
    return moved(state, { phase: "human", hold: "held", deadline: null });
  }
  return unchanged(state);
}

/**
 * 人が needs:* を外しても戻らない: 人待ちの理由を着手の合図待ち（signal）にし、戻らない理由を Issue にコメントで 1 回書く
 * （Issue #126 の R7。もう合図待ちなら書かない。合図をそろえれば ready で戻る）
 */
function stayForSignal(state: IssueState, note: CommentNote): Step {
  if (state.phase !== "human" || state.hold === "signal") return unchanged(state);
  return changed(state, { phase: "human", hold: "signal" }, [commentAction(state.issue, note)]);
}

/**
 * 人が人の番のラベル（needs:answer・needs:help）を外した（もう残っていない）: 自動の流れに戻す（人の番の出口。#61・#126）。
 * - 整えの途中（前の仕事が refine）: 整えの待ちにし、refine を写す（整えの回を取ったときに外したので、付け直す）。
 * - 実装・直しの途中（implement・fix）: implement:auto があり implement:interactive が無ければ、PR の今の事実で決めた待ちに戻す
 *   （leaveHuman。PR の頭の commit で両方が通っていれば Approve 待ち、ほかは前の仕事の待ちにし status:ready を写す。直しは、新しい PR を
 *   作らず、今ある PR の直しとして起動する）。無ければ戻らず、理由をコメントで書く（人が AI に任せないと決めた。R7）。
 * - まだ一度も着手していない: 着手の合図がそろっていれば（needs:* だけが邪魔をしていた）、実装の待ちにする（合図のラベルは人が付けたもの）。
 *   そろっていなければ、理由をコメントで書く（R7）。
 * - 整えの途中でも、着手の合図がそろっていれば、実装の待ちにする（合図と refine の両方があれば合図が勝つ、と同じ。
 *   人が合図をそろえるのと needs:* を外すのと、どちらが先でも同じ結果にする）。
 * 人の番でないとき・前の決まりの直し待ち（期限のある人の番）では何もしない。
 */
function onResume(state: IssueState, event: EventOf<"resume">): Step {
  if (state.turn !== "human" || isFixWait(state)) return unchanged(state);
  const wait = { phase: "waiting" as const, waitingSince: event.at, deadline: null };
  if (state.run === 0) {
    return event.ready && event.auto
      ? moved(state, { ...wait, work: "implement" })
      : stayForSignal(state, "no-signal");
  }
  if (state.work === "refine") {
    if (event.ready && event.auto) return moved(state, { ...wait, work: "implement" });
    return moved(state, wait, [statusAction(state.issue, LABELS.refine)]);
  }
  if (!event.auto) return stayForSignal(state, "no-auto");
  return leaveHuman(state, event.at, [statusAction(state.issue, LABELS.ready)], event.head);
}

/**
 * PR の頭の commit が head になった（Issue #126）。覚えている通った commit のうち、今の頭でないものを消す（古い commit で
 * Approve 待ちに戻さない・入らない）。
 * - Approve 待ちで、頭が通った commit から替わった（人が後から push した）: 通った印を消してレビュー待ちに戻す（外の番の期限。
 *   新しい頭のチェックを待つ）。
 * - レビュー待ち・通った commit を覚えている人待ち: 今の頭でない通った commit を消す（番は変えない）。
 * ほかは何もしない（AI の番の push は、その回の終わりで待ち直す）。
 */
function onPrPushed(state: IssueState, event: EventOf<"pr-pushed">): Step {
  const sha = event.head.sha;
  if (state.phase === "approval") {
    if (state.ciSha === sha) return unchanged(state);
    return moved(state, {
      phase: "reviewing",
      deadline: event.at + OUTSIDE_DEADLINE_MS,
      waitingSince: null,
      ...NOT_PASSED,
    });
  }
  if (state.phase !== "reviewing" && !tracksChecks(state)) return unchanged(state);
  const ciSha = state.ciSha === sha ? state.ciSha : null;
  const reviewSha = state.reviewSha === sha ? state.reviewSha : null;
  const pr = ciSha === null && reviewSha === null ? null : state.pr;
  return changed(state, { ciSha, reviewSha, pr });
}

/**
 * 閉じた PR を人が開き直した（Issue #126 の R5）。
 * - PR が閉じて人待ちになった Issue（理由 pr-closed）: 外の番にし、レビューと CI を待ち直す（外の番の期限。status:in-progress を写す。
 *   次の仕事は今ある PR の直し）。
 * - ほかの人待ち・待ちの番で、PR が閉じて仕事を implement に替えていた（着手したことがある）: 仕事を fix に戻す（今ある PR の直しから続け、
 *   2 つめの PR を作らない）。
 * ほかは何もしない（外の番・AI の番は、その回が PR の出来事を読む）。
 */
function onPrReopened(state: IssueState, event: EventOf<"pr-reopened">): Step {
  if (isFixWait(state)) return unchanged(state);
  if (state.phase === "human" && state.hold === "pr-closed") {
    return moved(
      state,
      {
        phase: "reviewing",
        work: "fix",
        deadline: event.at + OUTSIDE_DEADLINE_MS,
        waitingSince: null,
        ...NOT_PASSED,
      },
      [statusAction(state.issue, LABELS.inProgress)],
    );
  }
  const idle = state.phase === "human" || state.phase === "waiting";
  if (idle && state.run > 0 && state.work === "implement") return changed(state, { work: "fix" });
  return unchanged(state);
}

/**
 * 閉じた Issue を人が開き直した（Issue #126 の R6）: 終わりの番から出す。着手の合図がそろっていれば実装の待ち、refine があれば
 * 整えの待ち、どちらも無ければ人待ち（着手の合図待ち）にする。前の PR は使わない（次の仕事は実装。直しの回数・通った commit は消す）。
 * 終わりの番でなければ何もしない。
 */
function onReopened(state: IssueState, event: EventOf<"reopened">): Step {
  if (state.phase !== "done") return unchanged(state);
  const base = {
    deadline: null,
    fixes: 0,
    work: "implement" as const,
    reopenedAt: event.at,
    ...NOT_PASSED,
  };
  if (event.go) return moved(state, { ...base, phase: "waiting", waitingSince: event.at });
  if (event.refine) {
    return moved(state, { ...base, phase: "waiting", work: "refine", waitingSince: event.at });
  }
  return moved(state, { ...base, phase: "human", hold: "signal", waitingSince: null });
}

/**
 * マージされた・Issue が閉じた: 終わりの番にし、番のラベル（status:ready・status:in-progress・needs:answer・needs:help・
 * refine と旧ラベル）を外す写しを出す（Issue #97。終わった Issue に、人の番などのラベルを残さない）
 */
function onFinished(state: IssueState): Step {
  return moved(
    state,
    {
      phase: "done",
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
  "pr-reopened": onPrReopened,
  "pr-pushed": onPrPushed,
  "ready-failed": onReadyFailed,
  blocked: onBlocked,
  hold: onHold,
  resume: onResume,
  merged: onFinished,
  closed: onFinished,
  reopened: onReopened,
};

/**
 * 今の状態と出来事から、次の状態とすることを決める。時刻は出来事の at だけを使い、同じ入力にはいつも同じ答えを返す。
 * 状態が変わらないとき（重複・終わった Issue・表に無い場面）は、accepted が false で、することも無い。
 * 待ちの番になった Issue を AI の番にするのは、関門（gate.ts の admit）が受け持つ。
 */
export function decide(state: IssueState, event: TurnEvent): Step {
  // 終わりの番を出るのは、閉じた Issue を人が開き直したときだけ（Issue #126 の R6）
  if (state.turn === "done" && event.type !== "reopened") return unchanged(state);
  const handler = HANDLERS[event.type] as Handler<TurnEvent>;
  return settle(state, handler(state, event));
}
