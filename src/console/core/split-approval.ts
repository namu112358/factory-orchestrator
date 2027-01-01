/** 分割の案を管理画面から認める頼みの、読み方と答え方（docs/design/console.md の「分割の案を認める」） */
import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { PlanIdSchema, type SplitApprovalResult } from "../../flow/core/split.ts";

const schema = record({ repository: v.string(), issue: positiveInt, plan: PlanIdSchema });

export type SplitAsk = v.InferOutput<typeof schema>;

export function parseSplitAsk(body: unknown): SplitAsk | null {
  const read = v.safeParse(schema, body);
  return read.success ? read.output : null;
}

type Answer = { stage: "building" | "finished" } | { status: number; error: string };

const ANSWERS: Readonly<Partial<Record<SplitApprovalResult, Answer>>> = {
  requested: { stage: "building" },
  finished: { stage: "finished" },
  stale: { status: 409, error: "案が変わりました。読み直して、新しい案を確かめてください" },
  "no-permission": {
    status: 403,
    error: "このリポジトリに書き込む権限が GitHub に無いので、認められません",
  },
  "permission-unknown": {
    status: 502,
    error: "書き込みの権限を GitHub に確かめられませんでした。時間をおいてやり直してください",
  },
  "not-live": {
    status: 409,
    error: "このリポジトリは「running」でないので、分けられません。先に「running」にしてください",
  },
};

/** 頼みの結果の言葉から、画面への答え。言葉が進んでいなければ、本体の Worker に届いていない */
export const answerOf = (result: string): Answer =>
  ANSWERS[result as SplitApprovalResult] ?? {
    status: 502,
    error: "認められませんでした。時間をおいてやり直してください",
  };
