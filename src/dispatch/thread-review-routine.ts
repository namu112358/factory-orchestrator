import * as v from "valibot";

import { record } from "../flow/core/schema.ts";
import { readForRoutine } from "./ask-file.ts";
import type { AskHandler } from "./ask-store.ts";
import { reviewFileOf, seenReviews, type ThreadReviewRequest } from "./core/thread-review.ts";
import { githubAsk } from "./github-ask.ts";
import { keepAnswers } from "./thread-review-run.ts";
import { STAGES } from "./thread-review-stages.ts";

/** 判定の見直しを、判定用の Routine のセッションにさせる所 */

const asked = { batch: v.string() };
const askedShape = record(asked);
/** 指摘と返信の文は入れない（頼みの記録は消えないため） */
const claimedShape = record({ ...asked, seen: seenReviews });

export const threadReviewAsk = (kind: ThreadReviewRequest["kind"]): AskHandler => ({
  claim: async ({ env, d }, { context }) => {
    const { batch } = v.parse(askedShape, context);
    const run = { env, d, ask: await githubAsk(env, d, 1), batch };
    const opened = await STAGES[kind].open(run, false);
    if (opened === null) return null;
    const { material, seen } = opened;
    return { guide: STAGES[kind].routineGuide, material, context: { batch, seen } };
  },
  file: (at, ask, given) => {
    const file = reviewFileOf(given, v.parse(claimedShape, ask.context).seen);
    return file === null
      ? Promise.resolve({ problem: "パスの形が合わない" })
      : readForRoutine(at, ask, { given: file.path, ref: file.ref, patch: file.patch });
  },
  answer: async ({ env, d }, ask, given) => {
    const { batch, seen } = v.parse(claimedShape, ask.context);
    const { answers, instructions, note } = STAGES[kind];
    const reviews = answers(given, seen);
    // 欠けた答えは、期限までに直して送り直せる
    if (reviews.length < seen.length) return false;
    const by = { by: "routine", model: null } as const;
    await keepAnswers({ env, d, batch }, reviews, { instructions, note, ...by });
    return true;
  },
});
