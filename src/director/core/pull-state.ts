/** 今の PR の姿だけで決まる判定（時刻も台帳も使わない） */
import type { Check } from "../../github/core/check-state.ts";
import { gatesMissing, type ObservedPull } from "../../github/core/observe.ts";

/** 開いている間だけ止める（マージされた・閉じた PR の後始末は、印が残っていても進める） */
export const heldOpen = (pull: ObservedPull | null): boolean =>
  pull?.state === "open" && pull.held === true;

/**
 * 衝突を読むのは、チェックが通ったとき・設定の名前の CI のチェックがそろわないとき・落ちたのが題と本文のチェックだけのとき
 * （github/core/observe.ts の needsConflictRead）
 */
const sentBack = (pull: ObservedPull): boolean =>
  pull.changesRequestedAt !== null || pull.conflict || pull.queueFailed;

export const green = (pull: ObservedPull | null): boolean =>
  pull !== null && [pull.ci, pull.review].every((c) => c.state === "success") && !sentBack(pull);

/** 人待ちを解いてよいか。列に入っていて読まないだけで解くと、原因が残ったまま知らせが消え、列から外れるたびに知らせ直す */
export const passed = (pull: ObservedPull | null): boolean =>
  green(pull) && pull?.ci.unread !== true;

const failed = (pull: ObservedPull): boolean =>
  [pull.ci, pull.review].some((c) => c.state === "failure") || sentBack(pull);

/**
 * 落ちているもの。body: 題と本文のチェックだけ（直しても頭の commit が替わらない）。conflict: 土台との衝突だけ（直しの上限に
 * 数えない）。other: それ以外が落ちている（衝突が重なったものを含む）
 */
export type Failing = "body" | "conflict" | "other";

export function failingOf(pull: ObservedPull): Failing | null {
  if (!failed(pull)) return null;
  if (pull.conflict && !failed({ ...pull, conflict: false })) return "conflict";
  const body = pull.bodyOnly === true && pull.review.state !== "failure" && !sentBack(pull);
  return body ? "body" : "other";
}

export const headChanged = (row: { sha: string | null }, pull: ObservedPull | null): boolean =>
  row.sha !== null && pull !== null && pull.headSha !== row.sha;

export const halted = (c: Check): boolean =>
  c.state === "cancelled" || c.state === "action_required";

/** 合格のまま止まっている姿ではなくなった（閉じた・直しが要る・チェックが止まった）。流れている途中は含めない */
export const noLongerPassing = (pull: ObservedPull | null): boolean =>
  pull === null || failed(pull) || [pull.ci, pull.review].some(halted);

/**
 * 待っていたチェック（欠けていた門を含む）が付き、全部通った。会話で進めた PR の ci と review は、通ったものとして渡されることがあるので、読んだ
 * 答え（ready）で決める。衝突の計算中のほかに読まないのは、人が draft に戻したときで、もう待つものが無い
 */
function gatesSettled(pull: ObservedPull | null): boolean {
  if (pull?.attended === undefined) return pull !== null && passed(pull) && !gatesMissing(pull);
  return !pull.conflictPending && pull.attended.ready !== false;
}

/** 会話で進めた PR が Ready になった。門を待つのは draft の間だけ */
const gateWaived = (pull: ObservedPull | null): boolean =>
  pull?.attended !== undefined && !pull.draft && !pull.conflictPending;

/** チェックを待つ人待ちの原因が消えた: 付いて全部通ったか、合格のまま待つ姿ではなくなった（gate は、門だけを待つ人待ち） */
export const checksOver = (pull: ObservedPull | null, waiting: "gate" | "any" = "any"): boolean =>
  noLongerPassing(pull) || gatesSettled(pull) || (waiting === "gate" && gateWaived(pull));
