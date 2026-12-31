import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { readEvent } from "./schema.ts";

/**
 * Approve の後に中身が変わった PR の承認を外す頼み。受け口（ingest）が積み、写しの受け手（dispatch）が PR を読んで決める。
 * 頭の commit は載せない（受け手が読むまでに、また替わりうる）
 */
const ApprovalRecallRequestSchema = record({ kind: v.literal("approval-recall"), pr: positiveInt });

export type ApprovalRecallRequest = v.InferOutput<typeof ApprovalRecallRequestSchema>;

export const isApprovalRecallRequest = (x: unknown): x is ApprovalRecallRequest =>
  v.is(ApprovalRecallRequestSchema, x);

/** GitHub が push の前の頭を返すと、今の頭を承認していると読み違えるので、少しだけ待つ。検査が通って列に入るよりは、ずっと早い */
export const APPROVAL_RECALL_DELAY_SECONDS = 10;

/** 閉じている間の push には synchronize が来ず、開き直したときに頭が進む */
const mayMoveHead = (action: string | null): boolean =>
  action === "synchronize" || action === "reopened";

export function approvalRecallRequestOf(
  event: string,
  payload: unknown,
): ApprovalRecallRequest | null {
  if (event !== "pull_request") return null;
  const { action, pull_request: pull } = readEvent(payload);
  return mayMoveHead(action) && pull.number !== null
    ? { kind: "approval-recall", pr: pull.number }
    : null;
}
