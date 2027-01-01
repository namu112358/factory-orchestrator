import * as v from "valibot";

import { intAtLeast, record } from "../../flow/core/schema.ts";

/** picked: 2 体から選んだ・one-failed: 片方が失敗した・time-limit: 上限で 1 体に戻した */
const PAIR_RESULTS = ["picked", "one-failed", "time-limit"] as const;

/** 2 体にした理由。label: ラベル・effort: 手間・undecided: 作り方が決まらない */
const PAIR_REASONS = ["label", "effort", "undecided"] as const;

/** 1 日。1 つの回の期限より十分に長く、これより大きい値は誤りとみなす */
export const MAX_PAIR_MINUTES = 1440;

/**
 * 2 体で実装した回の結果（`/done` の任意の項目 `pair`）。文は受けない。minutes は、2 体を始めてから 1 体に決まるまでの分。
 * result が合えば、合わない reason・minutes だけを捨てる。丸ごと捨てると、その PR が 1 体の側に数えられ、比べを汚す
 */
export const PairSchema = v.pipe(
  record({
    result: v.picklist(PAIR_RESULTS),
    reason: v.fallback(v.optional(v.picklist(PAIR_REASONS)), undefined),
    minutes: v.fallback(v.optional(v.pipe(intAtLeast(0), v.maxValue(MAX_PAIR_MINUTES))), undefined),
  }),
  v.transform(({ result, reason, minutes }) => ({
    result,
    ...(reason === undefined ? {} : { reason }),
    ...(minutes === undefined ? {} : { minutes }),
  })),
);

export type Pair = v.InferOutput<typeof PairSchema>;
