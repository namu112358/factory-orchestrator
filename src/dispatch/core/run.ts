import * as v from "valibot";

import { END_DEF } from "../../flow/core/flow.ts";
import { MAX_FIRE_WAIT_MS } from "../../flow/core/rules.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { DONE_OUTCOMES, type DoneOutcome, type Job } from "../../flow/core/types.ts";
import { PullRequestInputSchema } from "./open-pull.ts";
import { PreReviewSchema } from "./prereview.ts";

/** 合わない `/done` は受けずに断る（Routine は failed で呼び直せる） */
export function outcomeFits(job: Job, outcome: DoneOutcome): boolean {
  return END_DEF[outcome].jobs.includes(job);
}

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/u;

export const SessionIdSchema = v.pipe(v.string(), v.regex(SESSION_ID));

/**
 * sessionId は、OpenTelemetry の記録を回に結ぶのに使う。形が合わなければ捨てて、回は取らせる
 * （指示文は環境変数が無いとき空の文字を送る。記録のための値で回を落とさない）
 */
const ClaimInputSchema = v.pipe(
  record({
    issue: positiveInt,
    run: positiveInt,
    session_id: v.fallback(v.optional(SessionIdSchema), undefined),
  }),
  v.transform(({ issue, run, session_id: sessionId }) => ({
    issue,
    run,
    ...(sessionId === undefined ? {} : { sessionId }),
  })),
);

export type ClaimInput = v.InferOutput<typeof ClaimInputSchema>;

/**
 * 合言葉はヘッダで受ける。prereview は、合う項目が 1 つも無ければキーごと持たない。
 * commentId: 問いを書いた Issue のコメントの番号（人の番の DM に文を出すのに使う。文は持たない）。
 * pullRequest: 指揮の App に作らせる PR（pr-created だけ。src/dispatch/core/open-pull.ts）。形が合わなければ `/done` ごと断る
 * （捨てると、指揮が来ない PR を待つ）
 */
const DoneInputSchema = v.pipe(
  record({
    issue: positiveInt,
    run: positiveInt,
    outcome: v.picklist(DONE_OUTCOMES),
    prereview: v.fallback(v.optional(PreReviewSchema), undefined),
    comment_id: v.fallback(v.optional(positiveInt), undefined),
    pull_request: v.optional(PullRequestInputSchema),
  }),
  v.check(
    ({ outcome, pull_request: pull }) => pull === undefined || outcome === "pr-created",
    "pull_request は pr-created だけに付ける",
  ),
  v.transform(({ prereview, comment_id: commentId, pull_request: pullRequest, ...done }) => ({
    ...done,
    ...(prereview ? { prereview } : {}),
    ...(commentId === undefined ? {} : { commentId }),
    ...(pullRequest === undefined ? {} : { pullRequest }),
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
