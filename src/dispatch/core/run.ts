import * as v from "valibot";

import { ASSESSABLE, type Assessment, needsAssessment } from "../../flow/core/assessment.ts";
import { END_DEF } from "../../flow/core/flow.ts";
import { LeftoversSchema } from "../../flow/core/leftovers.ts";
import { limitOf } from "../../flow/core/limits.ts";
import { parseRemaining, type Remaining } from "../../flow/core/remaining.ts";
import { MAX_FIRE_WAIT_MS } from "../../flow/core/rules.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { DONE_OUTCOMES, type DoneOutcome, type Job } from "../../flow/core/types.ts";
import { type PullRequestInput, PullRequestInputSchema } from "./open-pull.ts";
import { type PreReview, PreReviewSchema } from "./prereview.ts";
import { SessionIdSchema } from "./session-id.ts";

/** 合わない `/done` は受けずに断る（Routine は failed で呼び直せる） */
export function outcomeFits(job: Job, outcome: DoneOutcome): boolean {
  return END_DEF[outcome].jobs.includes(job);
}

/**
 * sessionId は、OpenTelemetry の記録を回に結ぶのに使う。形が合わなければ捨てて、回は取らせる
 * （手順は環境変数が無いとき空の文字を送る。記録のための値で回を落とさない）。
 * paste は、Routine に貼った指示文の版（docs/routine/prompt.md）。前の指示文は送らない
 */
const ClaimInputSchema = v.pipe(
  record({
    issue: positiveInt,
    run: positiveInt,
    session_id: v.fallback(v.optional(SessionIdSchema), undefined),
    paste: v.fallback(v.optional(positiveInt), undefined),
  }),
  v.transform(({ issue, run, session_id: sessionId, paste }) => ({
    issue,
    run,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(paste === undefined ? {} : { paste }),
  })),
);

export type ClaimInput = v.InferOutput<typeof ClaimInputSchema>;

const AssessmentSchema = record({
  risk: v.picklist(ASSESSABLE.risk),
  effort: v.picklist(ASSESSABLE.effort),
  priority: v.picklist(ASSESSABLE.priority),
});

type DoneExtras = {
  prereview?: PreReview | undefined;
  comment_id?: unknown;
  pull_request?: PullRequestInput | undefined;
  split?: unknown;
};
const optionalOf = ({
  prereview,
  comment_id: commentId,
  pull_request: pullRequest,
  split,
}: DoneExtras) => ({
  ...(prereview ? { prereview } : {}),
  ...(v.is(positiveInt, commentId) ? { commentId } : {}),
  ...(pullRequest === undefined ? {} : { pullRequest }),
  ...(split === undefined ? {} : { split, asked: commentId !== undefined }),
});

/** 調査に回す頼み。条件（段階・書いた人・1 度だけ）は、見直しで確かめる（director/core/auto-research.ts） */
const researchOf = (research: true | undefined): { research?: true } =>
  research === undefined ? {} : { research };

const leftoversOf = (leftovers: string[] | undefined): { leftovers?: string[] } =>
  leftovers?.length ? { leftovers } : {};

/** 見立ての要らない終わり方では読まずに捨てる */
function assessmentOf(outcome: DoneOutcome, given: unknown): { assessment?: Assessment } {
  const parsed = needsAssessment(outcome) ? v.safeParse(AssessmentSchema, given) : null;
  return parsed?.success ? { assessment: parsed.output } : {};
}

const REMAINING_OUTCOMES: ReadonlySet<DoneOutcome> = new Set(["pr-created", "fixed"]);

/** 台帳の 1 行に書ける長さに抑える（GitHub の Issue の本文の上限と同じなので、受入条件の写しは収まる） */
const MAX_REMAINING_LENGTH = limitOf("remaining-length");

/** 送られなかったこと（キー無し）と、形が合わないこと（null）を分ける。直しの回が何も送らないときに、前の残りを消さないため */
function remainingOf(outcome: DoneOutcome, given: unknown): { remaining?: Remaining | null } {
  if (given === undefined || !REMAINING_OUTCOMES.has(outcome)) return {};
  const remaining = parseRemaining(given);
  const fits = JSON.stringify(remaining).length <= MAX_REMAINING_LENGTH;
  return { remaining: fits ? remaining : null };
}

/**
 * 合言葉はヘッダで受ける。prereview は、合う項目が 1 つも無ければキーごと持たない。
 * commentId: 問いを書いた Issue のコメントの番号（人の番の DM に文を出すのに使う。文は持たない）。
 * pullRequest: オーケストレーターの App に作らせる PR（pr-created だけ。src/dispatch/core/open-pull.ts）。形が合わなければ `/done` ごと断る
 * （捨てると、オーケストレーターが来ない PR を待つ）。
 * split: 大きい Issue を分ける案（blocked だけ。中身は flow/core/split.ts で読み、合わないところを答えに書く）。
 * asked: 案と一緒に comment_id が届いた。形が合わず番号を捨てても true（問いが残るかもしれない案を、承認なしで分けない）。
 * leftovers: 範囲の外にした仕事のうち、扱う Issue の無いもの（Issue のコメントで人に知らせる。flow/core/leftovers.ts）。
 * remaining: 分けた PR の、同じ Issue で続ける分（pr-created・fixed だけ。ほかの終わり方では捨てる）。形が合わなければ null。
 * research: 答えを出すだけの Issue なので、人に渡す代わりに調査に回す（refined-interactive だけ。ほかに付けば断る。捨てると実装へ進む）。
 * assessment: リファインメントの見立て。整え終えた終わり方では 3 つとも要る（捨てて受けると、見立ての無いまま実装へ進む）
 */
const DoneInputSchema = v.pipe(
  record({
    issue: positiveInt,
    run: positiveInt,
    outcome: v.picklist(DONE_OUTCOMES),
    prereview: v.fallback(v.optional(PreReviewSchema), undefined),
    comment_id: v.optional(v.unknown()),
    pull_request: v.optional(PullRequestInputSchema),
    split: v.optional(v.unknown()),
    leftovers: v.fallback(v.optional(LeftoversSchema), undefined),
    remaining: v.optional(v.unknown()),
    research: v.optional(v.literal(true)),
    risk: v.optional(v.unknown()),
    effort: v.optional(v.unknown()),
    priority: v.optional(v.unknown()),
  }),
  v.check(
    ({ outcome, pull_request: pull }) => pull === undefined || outcome === "pr-created",
    "pull_request は pr-created だけに付ける",
  ),
  v.check(
    ({ outcome, split }) => split === undefined || outcome === "blocked",
    "split は blocked だけに付ける",
  ),
  v.check(
    ({ outcome, research }) => research === undefined || outcome === "refined-interactive",
    "research は refined-interactive だけに付ける",
  ),
  v.transform(({ issue, run, outcome, ...rest }) => ({
    issue,
    run,
    outcome,
    ...optionalOf(rest),
    ...leftoversOf(rest.leftovers),
    ...researchOf(rest.research),
    ...remainingOf(outcome, rest.remaining),
    ...assessmentOf(outcome, rest),
  })),
  v.check(
    ({ outcome, assessment }) => !needsAssessment(outcome) || assessment !== undefined,
    "整え終えた終わり方には、一覧にある risk・effort・priority が要る",
  ),
);

export type DoneInput = v.InferOutput<typeof DoneInputSchema>;

export function parseClaimInput(input: unknown): ClaimInput | null {
  const parsed = v.safeParse(ClaimInputSchema, input);
  return parsed.success ? parsed.output : null;
}

/** prereview・comment_id・leftovers・remaining の形が合わなくても `/done` は断らない（合う項目だけを拾う） */
export function parseDoneInput(input: unknown): DoneInput | null {
  const parsed = v.safeParse(DoneInputSchema, input);
  return parsed.success ? parsed.output : null;
}

/** since は、その回の起動を最初に試みた時刻 */
export function fireWaitedTooLong(since: number, now: number): boolean {
  return now - since >= MAX_FIRE_WAIT_MS;
}
