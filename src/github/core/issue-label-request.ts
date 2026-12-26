import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { id, read, text } from "./schema.ts";

/**
 * 作られた Issue に見立てのラベルを付ける頼み。受け口（ingest）が積み、受け手（dispatch）が Issue を読んで Claude API に聞く。
 * 本文はキューに載せない（受け手が読むまでの間の直しも拾うため）
 */
const IssueLabelRequestSchema = record({ kind: v.literal("issue-label"), issue: positiveInt });

type IssueLabelRequest = v.InferOutput<typeof IssueLabelRequestSchema>;

export function isIssueLabelRequest(x: unknown): x is IssueLabelRequest {
  return v.is(IssueLabelRequestSchema, x);
}

const openedShape = record({ action: text, issue: record({ number: id }) });

export function issueLabelRequestOf(event: string, payload: unknown): IssueLabelRequest | null {
  if (event !== "issues") return null;
  const p = read(openedShape, payload);
  if (p?.action !== "opened" || p.issue.number === null) return null;
  return { kind: "issue-label", issue: p.issue.number };
}
