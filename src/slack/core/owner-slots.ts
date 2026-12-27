/** 状況の投稿の、人ごとの枠（スキーマ・数え始め・文） */
import * as v from "valibot";

import type { Limits } from "../../dispatch/core/ports.ts";
import type { SlotKind } from "../../dispatch/core/slot.ts";
import { intAtLeast, nonEmptyText, positiveInt, record } from "../../flow/core/schema.ts";
import { escapeSlack } from "./mrkdwn.ts";

const count = intAtLeast(0);

const SlotUseSchema = record({ used: count, limit: positiveInt });

export const OwnerSlotsSchema = record({
  login: v.nullable(nonEmptyText()),
  used: count,
  limit: positiveInt,
  refinePriority: v.optional(SlotUseSchema),
  refineScope: v.optional(SlotUseSchema),
});

/**
 * login: 持ち主の分からない Issue は null にまとめる・used と limit: リファインメントの枠を分けて数えるときは実装の枠・
 * refinePriority・refineScope: 分けて数えるときだけ（リファインメントの列ごと）
 */
export type OwnerSlots = v.InferOutput<typeof OwnerSlotsSchema>;

export const emptySlots = (
  login: string | null,
  { perOwner, refinePerOwner: refine }: Limits,
): OwnerSlots => ({
  login,
  used: 0,
  limit: perOwner,
  ...(refine === undefined
    ? {}
    : {
        refinePriority: { used: 0, limit: refine.priority },
        refineScope: { used: 0, limit: refine.scope },
      }),
});

/** 分けて数えないときは、どの種類も 1 つの枠 */
export const slotUseOf = (slots: OwnerSlots, kind: SlotKind): { used: number } =>
  (kind === "refine-priority"
    ? slots.refinePriority
    : kind === "refine-scope"
      ? slots.refineScope
      : undefined) ?? slots;

export function ownerSlotsText(o: OwnerSlots): string {
  const who = o.login === null ? "持ち主なし" : escapeSlack(o.login);
  const [a, b] = [o.refinePriority, o.refineScope];
  return a && b
    ? `${who} 実装 ${o.used}/${o.limit} リファインメント 優先度 ${a.used}/${a.limit} 自動の範囲 ${b.used}/${b.limit}`
    : `${who} ${o.used}/${o.limit}`;
}
