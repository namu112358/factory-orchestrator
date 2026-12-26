/** 今の PR の姿だけで決まる判定（時刻も台帳も使わない） */
import type { Check, ObservedPull } from "../../github/core/observe.ts";

export const passed = (pull: ObservedPull | null): boolean =>
  pull !== null &&
  pull.ci.state === "success" &&
  pull.review.state === "success" &&
  pull.changesRequestedAt === null &&
  !pull.conflict &&
  !pull.queueFailed;
export const headChanged = (row: { sha: string | null }, pull: ObservedPull | null): boolean =>
  row.sha !== null && pull !== null && pull.headSha !== row.sha;

export const halted = (c: Check): boolean =>
  c.state === "cancelled" || c.state === "action_required";
/** 衝突は、チェックが通ったか CI のチェックが無いときだけ読む */
export const failed = (pull: ObservedPull): boolean =>
  pull.ci.state === "failure" ||
  pull.review.state === "failure" ||
  pull.changesRequestedAt !== null ||
  pull.conflict ||
  pull.queueFailed;

/** 合格のまま止まっている姿ではなくなった（閉じた・直しが要る・チェックが止まった）。流れている途中は含めない */
export const noLongerPassing = (pull: ObservedPull | null): boolean =>
  pull === null || failed(pull) || [pull.ci, pull.review].some(halted);
