import * as v from "valibot";

import { positiveInt, record } from "../flow/core/schema.ts";
import { readForRoutine } from "./ask-file.ts";
import type { AskAt, AskHandler } from "./ask-store.ts";
import { seenList, seenOf, threadAnswers, threadRoutineGuide } from "./core/thread-judge.ts";
import { githubAsk } from "./github-ask.ts";
import { GUIDE, type JudgeRun, keepAnswers, materialOf, openBatch } from "./thread-judge-run.ts";

/** スレッドの判定を、判定用の Routine のセッションにさせる所。材料・基準・答えの確かめは、Claude API に聞くとき（thread-judge-claude.ts）と同じ */

const asked = { pr: positiveInt, batch: v.string() };
const askedShape = record(asked);
/** 指摘と返信の文は入れない（頼みの記録は消えないため） */
const claimedShape = record({ ...asked, sha: v.string(), seen: seenList });

const runOf = async ({ env, d }: AskAt, context: unknown): Promise<JudgeRun> => {
  const { pr, batch } = v.parse(askedShape, context);
  return { env, d, ask: await githubAsk(env, d, 1), pr, batch };
};

export const threadAsk: AskHandler = {
  claim: async (at, ask) => {
    const run = await runOf(at, ask.context);
    const open = await openBatch(run);
    if (open === null) return null;
    const material = await materialOf(run, open);
    const { pr, batch } = run;
    return {
      guide: threadRoutineGuide(GUIDE),
      material,
      context: { pr, batch, sha: open.sha, seen: seenOf(open.threads, material) },
    };
  },
  file: (at, ask, given) =>
    readForRoutine(at, ask, { given, ref: v.parse(claimedShape, ask.context).sha }),
  answer: async (at, ask, given) => {
    const { sha, seen } = v.parse(claimedShape, ask.context);
    const answers = threadAnswers(
      given,
      seen.map(({ thread }) => thread),
    );
    // 欠けた答えは、期限までに直して送り直せる
    if (answers.size < seen.length) return false;
    await keepAnswers(
      await runOf(at, ask.context),
      { sha, seen, answers },
      { by: "routine", model: null },
    );
    return true;
  },
};
