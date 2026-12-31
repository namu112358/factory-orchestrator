import * as v from "valibot";

import { record } from "../flow/core/schema.ts";
import { readForRoutine } from "./ask-file.ts";
import type { AskHandler } from "./ask-store.ts";
import { reviewFileOf, seenReviews, type ThreadReviewRequest } from "./core/thread-review.ts";
import { githubAsk } from "./github-ask.ts";
import { askNext } from "./thread-review-pick.ts";
import { keepAnswers } from "./thread-review-run.ts";
import { STAGES } from "./thread-review-stages.ts";

/** 判定の見直しを、判定用の Routine のセッションにさせる所 */

const asked = { batch: v.string() };
const askedShape = record(asked);
/** 指摘と返信の文は入れない（頼みの記録は消えないため） */
const claimedShape = record({ ...asked, seen: seenReviews });

type Stage = (typeof STAGES)[ThreadReviewRequest["kind"]];

const claimOf =
  (stage: Stage): AskHandler["claim"] =>
  async ({ env, d }, { context }) => {
    const { batch } = v.parse(askedShape, context);
    const opened = await stage.open({ env, d, ask: await githubAsk(env, d, 1), batch }, false);
    if (opened === null) return null;
    const { material, seen } = opened;
    return { guide: stage.routineGuide, material, context: { batch, seen } };
  };

const file: AskHandler["file"] = (at, ask, given) => {
  const found = reviewFileOf(given, v.parse(claimedShape, ask.context).seen);
  return found === null
    ? Promise.resolve({ problem: "パスの形が合わない" })
    : readForRoutine(at, ask, { given: found.path, ref: found.ref, patch: found.patch });
};

const answerOf =
  (
    kind: ThreadReviewRequest["kind"],
    { answers, instructions, note }: Stage,
  ): AskHandler["answer"] =>
  async ({ env, d }, ask, given) => {
    const { batch, seen } = v.parse(claimedShape, ask.context);
    const reviews = answers(given, seen);
    // 欠けた答えは、期限までに直して送り直せる
    if (reviews.length < seen.length) return false;
    const by = { by: "routine", model: null } as const;
    await keepAnswers({ env, d, batch }, reviews, { instructions, note, ...by });
    await askNext(env, kind, d.now());
    return true;
  };

export const threadReviewAsk = (kind: ThreadReviewRequest["kind"]): AskHandler => ({
  claim: claimOf(STAGES[kind]),
  file,
  answer: answerOf(kind, STAGES[kind]),
});
