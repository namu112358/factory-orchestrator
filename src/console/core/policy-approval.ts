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

const APPROVAL_MS = 30 * 24 * 60 * 60 * 1000;

export const approvalExpiry = (approvedAt: number): number => approvedAt + APPROVAL_MS;
