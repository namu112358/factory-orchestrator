import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { nested, read, readEvent, text } from "./schema.ts";

/** PR の危なさを Claude に判定させる頼み。受け口（ingest）が積み、受け手（dispatch）が PR を読んで聞く */
const PullRiskRequestSchema = record({
  kind: v.literal("pull-risk"),
  pr: positiveInt,
  sha: v.string(),
});

export type PullRiskRequest = v.InferOutput<typeof PullRiskRequestSchema>;

export const isPullRiskRequest = (x: unknown): x is PullRiskRequest =>
  v.is(PullRiskRequestSchema, x);

const ACTIONS: ReadonlySet<string | null> = new Set([
  "opened",
  "synchronize",
  "reopened",
  "ready_for_review",
]);

const editedShape = record({ changes: nested({ base: nested({ ref: nested({ from: text }) }) }) });

/** 判定するのは差分なので、題と本文だけの編集では頼まない */
const movedBase = (payload: unknown): boolean =>
  (read(editedShape, payload)?.changes.base.ref.from ?? null) !== null;

const changesDiff = (action: string | null, payload: unknown): boolean =>
  ACTIONS.has(action) || (action === "edited" && movedBase(payload));

export function pullRiskRequestOf(
  event: string,
  payload: unknown,
  base: string,
): PullRiskRequest | null {
  if (event !== "pull_request") return null;
  const { action, pull_request: pull } = readEvent(payload);
  const { number: pr, head, draft } = pull;
  const judged = draft !== true && pull.base.ref === base;
  if (!judged) return null;
  if (!changesDiff(action, payload)) return null;
  return pr !== null && head.sha !== null ? { kind: "pull-risk", pr, sha: head.sha } : null;
}
