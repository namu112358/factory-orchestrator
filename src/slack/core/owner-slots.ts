/** 状況の投稿の、人ごとの枠（スキーマ・数え始め・文） */
import * as v from "valibot";

import { limitFor } from "../../dispatch/core/owner-limits.ts";
import type { Limits } from "../../dispatch/core/ports.ts";
import type { SlotKind } from "../../dispatch/core/slot.ts";
import { byCodeUnit } from "../../flow/core/order.ts";
import { loginKey } from "../../flow/core/person.ts";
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

export function emptySlots(login: string | null, limits: Limits): OwnerSlots {
  const empty = (kind: SlotKind) => ({
    used: 0,
    limit: limitFor(limits, login === null ? "" : loginKey(login), kind),
  });
  if (limits.refinePerOwner === undefined) return { login, ...empty("implement") };
  const [refinePriority, refineScope] = [empty("refine-priority"), empty("refine-scope")];
  return { login, ...empty("implement"), refinePriority, refineScope };
}

/** 分けて数えないときは、どの種類も 1 つの枠 */
export function slotUseOf(slots: OwnerSlots, kind: SlotKind): { used: number } {
  if (kind === "refine-priority") return slots.refinePriority ?? slots;
  if (kind === "refine-scope") return slots.refineScope ?? slots;
  return slots;
}

/** 人の並び。持ち主の分からないもの（""）は最後 */
export function byOwnerKey(a: string, b: string): number {
  if (a === "") return 1;
  return b === "" ? -1 : byCodeUnit(a, b);
}

export function ownerSlotsText(o: OwnerSlots): string {
  const who = o.login === null ? "持ち主なし" : escapeSlack(o.login);
  const [a, b] = [o.refinePriority, o.refineScope];
  return a && b
    ? `${who} 実装 ${o.used}/${o.limit} リファインメント 優先度 ${a.used}/${a.limit} 自動の範囲 ${b.used}/${b.limit}`
    : `${who} ${o.used}/${o.limit}`;
}
