import * as v from "valibot";

import { record } from "../flow/core/schema.ts";
import { readForRoutine } from "./ask-file.ts";
import type { AskHandler } from "./ask-store.ts";
import {
  reviewAnswers,
  reviewFileOf,
  reviewMaterial,
  reviewRoutineGuide,
  seenReviews,
} from "./core/thread-review.ts";
import { githubAsk } from "./github-ask.ts";
import { keepReviews, openForReview, REVIEW_GUIDE } from "./thread-review-run.ts";

/** 判定の見直しを、判定用の Routine のセッションにさせる所 */

const asked = { batch: v.string() };
const askedShape = record(asked);
/** 指摘と返信の文は入れない（頼みの記録は消えないため） */
const claimedShape = record({ ...asked, seen: seenReviews });

export const threadReviewAsk: AskHandler = {
  claim: async ({ env, d }, { context }) => {
    const { batch } = v.parse(askedShape, context);
    const shown = await openForReview({ env, d, ask: await githubAsk(env, d, 1), batch }, false);
    if (shown.length === 0) return null;
    return {
      guide: reviewRoutineGuide(REVIEW_GUIDE),
      material: reviewMaterial(shown),
      context: { batch, seen: shown.map(({ id, sha }) => ({ id, sha })) },
    };
  },
  file: (at, ask, given) => {
    const file = reviewFileOf(given, v.parse(claimedShape, ask.context).seen);
    return file === null
      ? Promise.resolve({ problem: "パスの形が合わない" })
      : readForRoutine(at, ask, { given: file.path, ref: file.ref });
  },
  answer: async ({ env, d }, ask, given) => {
    const { batch, seen } = v.parse(claimedShape, ask.context);
    const reviews = reviewAnswers(given, seen);
    // 欠けた答えは、期限までに直して送り直せる
    if (reviews.length < seen.length) return false;
    await keepReviews({ env, d, batch }, reviews, { by: "routine", model: null });
    return true;
  },
};
