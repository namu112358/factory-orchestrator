import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import {
  isCiCheck,
  isGateCheck,
  isReviewCheck,
  type Naming,
} from "../../repository/core/naming.ts";
import { type GithubEvent, readEvent } from "./schema.ts";

/**
 * 判定の要るレビューのスレッドを探す頼み。受け口（ingest）が積み、写しの受け手（dispatch）が PR を読んで記録する。頭の commit は
 * 載せない（受け手が読むまでに、また替わりうる）
 */
const ReviewThreadsRequestSchema = record({ kind: v.literal("review-threads"), pr: positiveInt });

export type ReviewThreadsRequest = v.InferOutput<typeof ReviewThreadsRequestSchema>;

export const isReviewThreadsRequest = (x: unknown): x is ReviewThreadsRequest =>
  v.is(ReviewThreadsRequestSchema, x);

/** 直しの回は、返信してから push する。push の前の頭で対象にしないよう、どのきっかけでも、これだけ待ってから読む */
export const REVIEW_THREADS_DELAY_SECONDS = 300;

/** ready_for_review は、検査が通っていない draft の間に付いた返信を拾うため */
const PULL_ACTIONS: ReadonlySet<string | null> = new Set([
  "synchronize",
  "reopened",
  "ready_for_review",
]);

/** 返信の無いスレッドは、門のチェックが全部通ってから対象になる。どれが最後に通るかは決まらないので、通るたびに積む */
function passedGatePull({ action, check_run: run }: GithubEvent, naming: Naming): number | null {
  if (action !== "completed" || run?.conclusion !== "success") return null;
  const { name, app } = run;
  const gate =
    isCiCheck(name, naming) || isGateCheck(name, app.slug) || isReviewCheck(name, app.slug, naming);
  return gate ? (run.pull_requests[0]?.number ?? null) : null;
}

function pullToRead(event: string, payload: unknown, naming: Naming): number | null {
  const read = readEvent(payload);
  if (event === "check_run") return passedGatePull(read, naming);
  // スレッドへの返信は、本文の空のレビューとして届く
  const moved =
    (event === "pull_request_review" && read.action === "submitted") ||
    (event === "pull_request" && PULL_ACTIONS.has(read.action));
  return moved ? read.pull_request.number : null;
}

export function reviewThreadsRequestOf(
  event: string,
  payload: unknown,
  naming: Naming,
): ReviewThreadsRequest | null {
  const pr = pullToRead(event, payload, naming);
  return pr === null ? null : { kind: "review-threads", pr };
}
