import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import type { ProposalChange } from "./proposals.ts";

/**
 * 方針の案のコメントを GitHub で読み直し、写しを今の中身に合わせる頼み。受け口（ingest）が積み、写しの受け手（dispatch）が書く。
 * 中身は載せない（受け手が読むまでに、また替わりうる）
 */
const ProposalCheckRequestSchema = record({
  kind: v.literal("proposal-check"),
  issue: positiveInt,
  comment: positiveInt,
});

export type ProposalCheckRequest = v.InferOutput<typeof ProposalCheckRequestSchema>;

export const isProposalCheckRequest = (x: unknown): x is ProposalCheckRequest =>
  v.is(ProposalCheckRequestSchema, x);

/** 続けて編集されたとき、後の編集が GitHub の答えに出てから読む */
export const PROPOSAL_CHECK_DELAY_SECONDS = 60;

/**
 * 出来事だけでは写しが正しいと言えないときの頼み。無ければ null。
 * writer が null: 書き込みの権限を聞けなかった。編集: GitHub の時刻は秒までなので、同じ秒の編集は、届いた順からは前後が分からない
 */
export function proposalCheckRequestOf(
  { marked, action, issue, commentId }: ProposalChange,
  writer: boolean | null,
): ProposalCheckRequest | null {
  const unsure = writer === null || action === "edited";
  return marked && unsure ? { kind: "proposal-check", issue, comment: commentId } : null;
}
