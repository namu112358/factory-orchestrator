/** 人が離れている間（AFK）、衝突だけの PR を直さずに置く（docs/design/director.md の「人が離れている間（AFK）」） */
import type { ObservedPull } from "../../github/core/observe.ts";
import { passed } from "./pull-state.ts";

/** 効いている AFK。until は切れる予定の時刻（予定が無ければ null） */
export type AfkNow = { until: number | null };

/**
 * 衝突のほかは合格で、持ち主の Approve を待つ PR か。衝突した PR では CI が起動しないので、検査が流れていない PR を Approve 待ちに
 * 入れないように、衝突を除いても合格かを見る
 */
const onlyConflicts = (pull: ObservedPull | null): boolean =>
  pull?.awaitsApproval === true && pull.conflict && passed({ ...pull, conflict: false });

/**
 * 置くなら、その状態と、AFK が切れて見直す時刻。直しの起動を抑えるだけでは、レビュー待ちの期限切れで人待ちになるので、Approve 待ちにする
 */
export const conflictHold = (pull: ObservedPull | null, afk: AfkNow | null | undefined) =>
  afk && onlyConflicts(pull) ? { phase: "approve-wait" as const, nextAt: afk.until } : null;
