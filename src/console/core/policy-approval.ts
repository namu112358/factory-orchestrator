import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";

const approveSchema = record({
  repository: v.string(),
  issue: positiveInt,
  /** 画面に出ていた文。今の案と比べるだけで、承認した文としては残さない */
  text: v.string(),
});

export type ApproveAsk = v.InferOutput<typeof approveSchema>;

export function parseApprove(body: unknown): ApproveAsk | null {
  const read = v.safeParse(approveSchema, body);
  return read.success ? read.output : null;
}

const revokeSchema = record({ id: v.string() });

/** 取り消す承認の ID */
export function parseRevoke(body: unknown): string | null {
  const read = v.safeParse(revokeSchema, body);
  return read.success ? read.output.id : null;
}

const APPROVAL_MS = 30 * 24 * 60 * 60 * 1000;

export const approvalExpiry = (approvedAt: number): number => approvedAt + APPROVAL_MS;
