import * as v from "valibot";

/** 過去の Issue での試しの、管理画面の Worker と本体の Worker の間の決まり */

/** 頼んでから、本体の Worker が受けるまでの期限 */
export const TRIAL_START_MS = 60_000;

export type TrialResult =
  | "queued"
  | "running"
  | "done"
  | "paused"
  | "no-key"
  | "no-issues"
  | "no-answers"
  | "unreachable";

/** コンマでつないだラベル。取れなければ null */
const labels = v.nullable(v.string());

export const trialAnswersSchema = v.array(
  v.object({
    issue: v.number(),
    title: v.string(),
    /** 今付いているラベル */
    current: v.string(),
    /** モデルごとの見立て（頼んだモデルの順） */
    chosen: v.array(labels),
  }),
);

export type TrialAnswers = v.InferOutput<typeof trialAnswersSchema>;
