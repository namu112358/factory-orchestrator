import * as v from "valibot";

import { LABEL_MODELS } from "../../dispatch/core/issue-label.ts";
import {
  type TrialAnswers,
  trialAnswersSchema,
  type TrialResult,
} from "../../flow/core/label-trial.ts";
import { record } from "../../flow/core/schema.ts";
import { MAX_INSTRUCTIONS } from "./label-instructions.ts";

const schema = record({
  repository: v.string(),
  instructions: v.pipe(v.string(), v.trim(), v.maxLength(MAX_INSTRUCTIONS)),
  models: v.pipe(
    v.array(v.picklist(LABEL_MODELS)),
    v.minLength(1),
    v.maxLength(LABEL_MODELS.length),
    v.check((models) => new Set(models).size === models.length),
  ),
});

export type LabelTrial = v.InferOutput<typeof schema>;

export function parseLabelTrial(body: unknown): LabelTrial | null {
  const read = v.safeParse(schema, body);
  return read.success ? read.output : null;
}

const PROBLEMS: Readonly<Partial<Record<TrialResult, string>>> = {
  paused: "このリポジトリは止めているので、試せません",
  "no-key": "使える Claude API のキーがありません",
  "no-issues": "危険度・手間・優先度のそろった Issue が、最近の 100 件にありません",
  "no-answers":
    "Claude API から見立てを 1 件も取れませんでした。「Claude API のキー」の状態を確かめ、問題が無ければ時間をおいてやり直してください",
  unreachable:
    "GitHub から Issue を読めなかったか、途中で失敗しました。時間をおいてやり直してください",
};

/** 試せなかった理由の文 */
export const trialProblem = (result: string): string =>
  PROBLEMS[result as TrialResult] ??
  "本体の Worker から結果が届きませんでした。時間をおいてやり直してください";

export function parseTrialAnswers(text: string | null): TrialAnswers | null {
  if (text === null) return null;
  const read = v.safeParse(trialAnswersSchema, JSON.parse(text));
  return read.success ? read.output : null;
}
