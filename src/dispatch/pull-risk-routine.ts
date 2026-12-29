import * as v from "valibot";

import { positiveInt, record } from "../flow/core/schema.ts";
import { namingOf } from "../repository/naming.ts";
import { type AskHandler, takeRead } from "./ask-store.ts";
import {
  CHARS_SPENT,
  MAX_READ_CHARS,
  MAX_READS,
  readPathOf,
  readProblem,
  riskGuide,
  routineAnswer,
  withOwners,
} from "./core/pull-risk.ts";
import { riskReader } from "./pull-risk-read.ts";
import { noteRisk } from "./pull-risk-store.ts";
import { readPull, targetOf } from "./pull-risk-target.ts";

/** PR の危なさの判定を、Routine のセッションにさせる所。何を読ませ、答えをどう直すかは、Claude API に聞くとき（pull-risk-claude.ts）と同じ */

const asked = { pr: positiveInt, sha: v.string() };
const askedShape = record(asked);
/** owned: 変えたファイルのうち、持ち主のいるもの。答えを受けるときに、PR を読み直さずに段を直す */
const claimedShape = record({
  ...asked,
  baseSha: v.string(),
  owned: v.array(v.string()),
});

export const riskAsk: AskHandler = {
  claim: async ({ env, d }, ask) => {
    const { pr, sha } = v.parse(askedShape, ask.context);
    const reader = await riskReader(env, d, 1);
    const target = await targetOf(reader, { pr, sha }, namingOf(env).baseBranch);
    if (target === null) return null;
    const read = await readPull(reader, target.pull);
    if ("verdict" in read) return null;
    const { material, codeowners, owned } = read;
    return {
      guide: riskGuide({ criteria: target.criteria, codeowners }),
      material,
      context: { pr, sha, baseSha: target.pull.baseSha, owned },
    };
  },
  file: async ({ env, d }, ask, given) => {
    const path = readPathOf({ path: given });
    if (path === null) return { problem: "パスの形が合わない" };
    const once = { column: "reads", amount: 1, limit: MAX_READS } as const;
    if (!(await takeRead(env, ask.id, once))) return { problem: "読める回数を使い切った" };
    const reader = await riskReader(env, d, 1);
    const { baseSha } = v.parse(claimedShape, ask.context);
    const content = await reader.file(path, baseSha).catch(() => undefined);
    const problem = readProblem(content, { reads: ask.reads, chars: ask.readChars });
    if (problem !== null) return { problem };
    const text = content ?? "";
    const taken = { column: "read_chars", amount: text.length, limit: MAX_READ_CHARS } as const;
    return (await takeRead(env, ask.id, taken)) ? { content: text } : { problem: CHARS_SPENT };
  },
  answer: async ({ env, d }, ask, given) => {
    const verdict = routineAnswer(given);
    if (verdict === null) return false;
    const { pr, sha, owned } = v.parse(claimedShape, ask.context);
    const at = { pr, sha, started: ask.firedAt, now: d.now() };
    const used = { model: null, keyTail: null, reads: ask.reads, input: 0, output: 0 };
    await noteRisk(env, at, { result: "judged", verdict: withOwners(verdict, owned), used });
    return true;
  },
};
