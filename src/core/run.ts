import { MAX_FIRE_WAIT_MS } from "./rules.ts";
import { parsePreReview, type PreReview } from "./prereview.ts";
import { END_DEF } from "./flow.ts";
import type { Job } from "./types.ts";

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

/** sessionId は、OpenTelemetry の記録を回に結ぶのに使う */
export type ClaimInput = { issue: number; run: number; sessionId?: string };

export const SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

/**
 * 合言葉はヘッダで受ける。prereview は、合う項目が 1 つも無ければキーごと持たない。
 * commentId: 問いを書いた Issue のコメントの番号（人の番の DM に文を出すのに使う。文は持たない）
 */
export type DoneInput = {
  issue: number;
  run: number;
  outcome: DoneOutcome;
  prereview?: PreReview;
  commentId?: number;
};

const positiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

const asRecord = (input: unknown): Record<string, unknown> | null =>
  typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;

export function parseClaimInput(input: unknown): ClaimInput | null {
  const r = asRecord(input);
  if (!r || !positiveInt(r.issue) || !positiveInt(r.run)) return null;
  const sessionId = r.session_id;
  if (sessionId === undefined) return { issue: r.issue, run: r.run };
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return null;
  return { issue: r.issue, run: r.run, sessionId };
}

/** prereview・comment_id の形が合わなくても `/done` は断らない（合う項目だけを拾う） */
export function parseDoneInput(input: unknown): DoneInput | null {
  const r = asRecord(input);
  const outcome = r?.outcome;
  if (!r || !positiveInt(r.issue) || !positiveInt(r.run) || typeof outcome !== "string")
    return null;
  if (!(DONE_OUTCOMES as readonly string[]).includes(outcome)) return null;
  const done: DoneInput = { issue: r.issue, run: r.run, outcome: outcome as DoneOutcome };
  const prereview = parsePreReview(r.prereview);
  return {
    ...done,
    ...(prereview ? { prereview } : {}),
    ...(positiveInt(r.comment_id) ? { commentId: r.comment_id } : {}),
  };
}

/** since は、その回の起動を最初に試みた時刻 */
export function fireWaitedTooLong(since: number, now: number): boolean {
  return now - since >= MAX_FIRE_WAIT_MS;
}
