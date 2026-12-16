import { MAX_FIRE_WAIT_MS } from "./rules.ts";
import { parsePreReview, type PreReview } from "./prereview.ts";
import type { Job } from "./types.ts";

/**
 * Routine の 1 回の終わり方。pr-created: PR を作った・refined: Issue を整え終え、AI の実装を勧める（implement:auto）・
 * refined-interactive: Issue を整え終え、人と対話するセッションで進める（implement:interactive。仕組みのファイルに触るときなど）・
 * fixed: 指摘と落ちた検査を直してブランチを更新した・blocked: 確認事項で止まった・failed: 失敗した
 */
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

/**
 * 仕事ごとに受ける終わり方。blocked・failed はどの仕事でも受ける。pr-created は実装とレビューの起こし直し、refined・refined-interactive は整えだけ、
 * fixed は直しだけ。
 * 仕事を足すときは、ここに足す（足さないと、その仕事の終わり方は合わないとして断る）。
 */
const OUTCOMES_BY_JOB: Readonly<Record<Job, readonly DoneOutcome[]>> = {
  implement: ["pr-created", "blocked", "failed"],
  rereview: ["pr-created", "blocked", "failed"],
  refine: ["refined", "refined-interactive", "blocked", "failed"],
  fix: ["fixed", "blocked", "failed"],
};

/** 終わり方が、回を取ったときの仕事に合うか（合わない `/done` は受けずに断る。Routine は failed で呼び直せる） */
export function outcomeFits(job: Job, outcome: DoneOutcome): boolean {
  return OUTCOMES_BY_JOB[job].includes(outcome);
}

/** `/claim` の本文。sessionId は任意（Routine のセッションの ID。OpenTelemetry の記録を回に結ぶ） */
export type ClaimInput = { issue: number; run: number; sessionId?: string };

/** セッションの ID の形（英数字と `_`・`-`・`.`・`:`。200 文字まで） */
export const SESSION_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

/**
 * `/done` の本文（合言葉はヘッダで受ける）。prereview は任意（push の前のレビューの結果。Issue #68。形の合う項目だけ）。
 * 無い・合う項目が 1 つも無いときは、キーごと持たない
 */
export type DoneInput = {
  issue: number;
  run: number;
  outcome: DoneOutcome;
  prereview?: PreReview;
};

const positiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

const asRecord = (input: unknown): Record<string, unknown> | null =>
  typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;

/** `/claim` の本文を確かめる。Issue と回は 1 以上の整数。session_id は任意で、あれば SESSION_ID の形。形が合わなければ null */
export function parseClaimInput(input: unknown): ClaimInput | null {
  const r = asRecord(input);
  if (!r || !positiveInt(r.issue) || !positiveInt(r.run)) return null;
  const sessionId = r.session_id;
  if (sessionId === undefined) return { issue: r.issue, run: r.run };
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return null;
  return { issue: r.issue, run: r.run, sessionId };
}

/**
 * `/done` の本文を確かめる。終わり方は DONE_OUTCOMES のどれか。形が合わなければ null。
 * prereview（任意）は形の合う項目だけを拾い、合わない値は捨てる（prereview の形で `/done` を断らない）
 */
export function parseDoneInput(input: unknown): DoneInput | null {
  const r = asRecord(input);
  const outcome = r?.outcome;
  if (!r || !positiveInt(r.issue) || !positiveInt(r.run) || typeof outcome !== "string")
    return null;
  if (!(DONE_OUTCOMES as readonly string[]).includes(outcome)) return null;
  const done: DoneInput = { issue: r.issue, run: r.run, outcome: outcome as DoneOutcome };
  const prereview = parsePreReview(r.prereview);
  return prereview ? { ...done, prereview } : done;
}

/** 起動を待った長さが上限（MAX_FIRE_WAIT_MS）に達したか。since: その回の起動を最初に試みた時刻 */
export function fireWaitedTooLong(since: number, now: number): boolean {
  return now - since >= MAX_FIRE_WAIT_MS;
}
