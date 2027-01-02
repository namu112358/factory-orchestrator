/**
 * 持ち主の Approve だけを待つ PR を、人が離れている間（AFK）と、戻った後に入れる順番を待つ間は、衝突しても直さずに置く。
 * 順番を決める PR には、AFK の間に印を付ける（docs/design/director.md の「人が離れている間（AFK）」）
 */
import { LABELS } from "../../flow/core/labels.ts";
import type { Observed, ObservedPull } from "../../github/core/observe.ts";
import { heldOpen, passed } from "./pull-state.ts";

/** 衝突を置く間。until は切れる予定の時刻（予定が無い AFK と、順番待ちは null） */
export type HoldSpan = { until: number | null };

/**
 * 衝突を除けば合格で、持ち主の Approve を待つ PR か。衝突した PR では CI が起動しないので、検査が流れていない PR を Approve 待ちに
 * 入れないように、衝突を除いても合格かを見る
 */
const awaitsOwner = (pull: ObservedPull): boolean =>
  pull.awaitsApproval === true && passed({ ...pull, conflict: false });

/**
 * 置くなら、その状態と、切れて見直す時刻。直しの起動を抑えるだけでは、レビュー待ちの期限切れで人待ちになるので、Approve 待ちにする
 */
export const conflictHold = (pull: ObservedPull | null, span: HoldSpan | null | undefined) =>
  span && pull?.conflict && awaitsOwner(pull)
    ? { phase: "approve-wait" as const, nextAt: span.until }
    : null;

/** 会話で進めた PR は、検査とレビューを読めなかったときは、Approve を待つかが入らない */
const unread = (pull: ObservedPull): boolean =>
  pull.attended !== undefined && pull.awaitsApproval === undefined;

/**
 * 閉じた PR のほか、PR に next:human が付いたときと、会話で進めた PR の向き先が替わるなどで直しを受け持てなくなったときも、順番から
 * 外す（残すと、だれも直さない先頭になり、組の後ろが知らせも無く止まる）
 */
const leftOrder = (pull: ObservedPull): boolean =>
  pull.state !== "open" || heldOpen(pull) || pull.attended?.outside === true;

/**
 * 見直した PR に残す印（AFK の間に Approve を待っていれば、その AFK の始まり）。mark は今の印、since は効いている AFK の始まり。
 * 前の AFK の印と、AFK が終わった後の印は、マージされるか、閉じるか、人が引き取るまで替えない（次の AFK の間の様子で外すと、
 * まだ入れていない PR が順番から抜ける）
 */
export function awaitMark(
  { labels, pull }: Pick<Observed, "labels"> & { pull: ObservedPull },
  mark: number | null,
  since: number | null,
): number | null {
  if (leftOrder(pull) || labels.includes(LABELS.human)) return null;
  if (mark !== null && mark !== since) return mark;
  if (since === null || unread(pull)) return mark;
  return awaitsOwner(pull) ? since : null;
}
