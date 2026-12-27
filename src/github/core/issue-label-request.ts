import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { isSplitChild } from "../../flow/core/split.ts";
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

const openedShape = record({
  action: text,
  issue: record({ number: id, body: v.nullish(v.string()) }),
});

/**
 * 分割で作った子は頼まない。見立ては案の中で決まっていて、優先度は前提を結んだ後に付く（先に付くと、前提より前に着手される。
 * src/dispatch/split-issue.ts）
 */
export function issueLabelRequestOf(event: string, payload: unknown): IssueLabelRequest | null {
  if (event !== "issues") return null;
  const p = read(openedShape, payload);
  if (p?.action !== "opened" || p.issue.number === null) return null;
  if (isSplitChild(p.issue.body ?? "")) return null;
  return { kind: "issue-label", issue: p.issue.number };
}
