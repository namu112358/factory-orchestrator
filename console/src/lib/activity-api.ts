import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, request } from "./api.ts";

const countedSchema = v.object({
  current: v.number(),
  /** 直前の、同じ長さの期間 */
  previous: v.number(),
  /** 今の期間を 12 に分けた推移（古い順） */
  trend: v.array(v.number()),
});
export type Counted = v.InferOutput<typeof countedSchema>;

/** rate: 分母が 0 なら null（0% と読ませない） */
const ratioSchema = v.object({
  rate: v.nullable(v.number()),
  count: v.number(),
  total: v.number(),
});
const ratesSchema = v.object({ current: ratioSchema, previous: ratioSchema });
export type Rates = v.InferOutput<typeof ratesSchema>;

const activitySchema = v.object({
  fires: countedSchema,
  auto_merges: countedSchema,
  auto_merge_rate: ratesSchema,
  unattended_rate: ratesSchema,
});
export type Activity = v.InferOutput<typeof activitySchema>;

/** 成績を見られる期間の長さ（時間）。src/console/core/activity.ts が受けるもの */
export type Hours = 6 | 24 | 168;

export const activityQuery = (account: string, repository: string, hours: Hours) =>
  queryOptions({
    queryKey: ["account", account, "activity", repository, hours],
    queryFn: async () => {
      const asked = new URLSearchParams({ repository, hours: String(hours) });
      return v.parse(activitySchema, await request(accountPath(account, `activity?${asked}`)));
    },
  });
