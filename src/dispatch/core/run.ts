import * as v from "valibot";

import { END_DEF } from "../../flow/core/flow.ts";
import { MAX_FIRE_WAIT_MS } from "../../flow/core/rules.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import type { Job } from "../../flow/core/types.ts";
import { PreReviewSchema } from "./prereview.ts";

/** flow.json の ends の、Routine の終わり方と同じ */
export type DoneOutcome =
  | "pr-created"
  | "refined"
  | "refined-interactive"
  | "fixed"
  | "blocked"
  | "failed";

export const DONE_OUTCOMES: readonly DoneOutcome[] = [
  "pr-created",
  "refined",
  "refined-interactive",
  "fixed",
  "blocked",
  "failed",
];

/** 合わない `/done` は受けずに断る（Routine は failed で呼び直せる） */
export function outcomeFits(job: Job, outcome: DoneOutcome): boolean {
  return END_DEF[outcome].jobs.includes(job);
}

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

export const SessionIdSchema = v.pipe(v.string(), v.regex(SESSION_ID));

/** sessionId は、OpenTelemetry の記録を回に結ぶのに使う */
const ClaimInputSchema = v.pipe(
  record({ issue: positiveInt, run: positiveInt, session_id: v.optional(SessionIdSchema) }),
  v.transform(({ issue, run, session_id: sessionId }) => ({
    issue,
    run,
    ...(sessionId === undefined ? {} : { sessionId }),
  })),
);

export type ClaimInput = v.InferOutput<typeof ClaimInputSchema>;

/**
 * 合言葉はヘッダで受ける。prereview は、合う項目が 1 つも無ければキーごと持たない。
 * commentId: 問いを書いた Issue のコメントの番号（人の番の DM に文を出すのに使う。文は持たない）
 */
const DoneInputSchema = v.pipe(
  record({
    issue: positiveInt,
    run: positiveInt,
    outcome: v.picklist(DONE_OUTCOMES),
    prereview: v.fallback(v.optional(PreReviewSchema), undefined),
    comment_id: v.fallback(v.optional(positiveInt), undefined),
  }),
  v.transform(({ prereview, comment_id: commentId, ...done }) => ({
    ...done,
    ...(prereview ? { prereview } : {}),
    ...(commentId === undefined ? {} : { commentId }),
  })),
);

export type DoneInput = v.InferOutput<typeof DoneInputSchema>;

export function parseClaimInput(input: unknown): ClaimInput | null {
  const parsed = v.safeParse(ClaimInputSchema, input);
  return parsed.success ? parsed.output : null;
}

/** prereview・comment_id の形が合わなくても `/done` は断らない（合う項目だけを拾う） */
export function parseDoneInput(input: unknown): DoneInput | null {
  const parsed = v.safeParse(DoneInputSchema, input);
  return parsed.success ? parsed.output : null;
}

/** since は、その回の起動を最初に試みた時刻 */
export function fireWaitedTooLong(since: number, now: number): boolean {
  return now - since >= MAX_FIRE_WAIT_MS;
}
