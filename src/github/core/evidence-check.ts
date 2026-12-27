import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { readEvent } from "./schema.ts";

/**
 * PR に置いた証拠が、今の頭の commit でも通用するかを確かめる頼み。受け口（ingest）が積み、写しの受け手（dispatch）が PR を読んで
 * 印を書く。頭の commit は載せない（受け手が読むまでに、また替わりうる）
 */
const EvidenceCheckRequestSchema = record({ kind: v.literal("evidence-check"), pr: positiveInt });

export type EvidenceCheckRequest = v.InferOutput<typeof EvidenceCheckRequestSchema>;

export const isEvidenceCheckRequest = (x: unknown): x is EvidenceCheckRequest =>
  v.is(EvidenceCheckRequestSchema, x);

/** 直す回は、push してから証拠を替える。替える前の証拠に印を付けないように、これだけ待ってから確かめる */
export const EVIDENCE_CHECK_DELAY_SECONDS = 300;

/** ready_for_review は、PR を作った後に置かれた証拠（置いたことは Webhook で届かない）を、人が見る前に確かめるため */
const ACTIONS: ReadonlySet<string | null> = new Set(["synchronize", "ready_for_review"]);

export function evidenceCheckRequestOf(
  event: string,
  payload: unknown,
): EvidenceCheckRequest | null {
  if (event !== "pull_request") return null;
  const { action, pull_request: pull } = readEvent(payload);
  return ACTIONS.has(action) && pull.number !== null
    ? { kind: "evidence-check", pr: pull.number }
    : null;
}
