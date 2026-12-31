import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { readEvent } from "./schema.ts";

/**
 * PR が持ち主の Approve を待つかを判定し、App の名前でチェックを書く頼み。受け口（ingest）が積み、写しの受け手（dispatch）が PR を読んで決める。
 * 判定は、本文も頭の commit も今のものを読んでする（受け手が読むまでに、また替わりうる）。sha は、読めなかったときに、そこへ書いた前の
 * success を消すためだけに使う
 */
const ApprovalCheckRequestSchema = record({
  kind: v.literal("approval-check"),
  pr: positiveInt,
  sha: v.string(),
  /** 開いている PR の判定し直し。同じ答えがもう付いていれば書かない */
  recheck: v.optional(v.boolean()),
});

export type ApprovalCheckRequest = v.InferOutput<typeof ApprovalCheckRequestSchema>;

export const isApprovalCheckRequest = (x: unknown): x is ApprovalCheckRequest =>
  v.is(ApprovalCheckRequestSchema, x);

/** チェックは頭の commit ごとに要り、答えは本文と向き先（edited）で変わる */
const ACTIONS: ReadonlySet<string | null> = new Set([
  "opened",
  "synchronize",
  "reopened",
  "edited",
  "ready_for_review",
]);

export function approvalCheckRequestOf(
  event: string,
  payload: unknown,
): ApprovalCheckRequest | null {
  if (event !== "pull_request") return null;
  const { action, pull_request: pull } = readEvent(payload);
  const { number: pr, head } = pull;
  return ACTIONS.has(action) && pr !== null && head.sha !== null
    ? { kind: "approval-check", pr, sha: head.sha }
    : null;
}

/** 開いている PR を全部判定し直す頼み。承認の取り消しと「レビューする対象」の変更では、PR の出来事が届かないため */
const ApprovalSweepRequestSchema = record({ kind: v.literal("approval-sweep") });

export type ApprovalSweepRequest = v.InferOutput<typeof ApprovalSweepRequestSchema>;

export const isApprovalSweepRequest = (x: unknown): x is ApprovalSweepRequest =>
  v.is(ApprovalSweepRequestSchema, x);

const openPulls = v.array(record({ number: positiveInt, head: record({ sha: v.string() }) }));

/** `GET /pulls` の答えから、判定し直す頼み。読めなければ null */
export function approvalRechecks(json: unknown): ApprovalCheckRequest[] | null {
  const read = v.safeParse(openPulls, json);
  return read.success
    ? read.output.map((pull) => ({
        kind: "approval-check",
        pr: pull.number,
        sha: pull.head.sha,
        recheck: true,
      }))
    : null;
}
