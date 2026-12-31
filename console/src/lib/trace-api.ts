import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, request } from "./api.ts";

const common = {
  id: v.string(),
  parent_id: v.nullable(v.string()),
  name: v.string(),
  start: v.nullable(v.number()),
  end: v.nullable(v.number()),
  result: v.nullable(v.picklist(["success", "failure", "rejected"])),
};

const spanSchema = v.variant("kind", [
  v.object({
    ...common,
    kind: v.literal("agent"),
    role: v.picklist(["main", "review", "unknown"]),
    model: v.nullable(v.string()),
    cost_usd: v.nullable(v.number()),
    cost_estimate: v.nullable(v.string()),
    ai_calls: v.number(),
    tool_calls: v.number(),
  }),
  v.object({
    ...common,
    kind: v.literal("run"),
    /** 人と進めたセッションの、費用を PR に結んだ根拠。自動の回は null */
    cost_basis: v.nullable(
      v.array(v.object({ basis: v.string(), cost_usd: v.nullable(v.number()) })),
    ),
  }),
  v.object({
    ...common,
    kind: v.picklist(["ai_call", "tool", "local_check", "push", "check", "queue"]),
  }),
]);
export type Span = v.InferOutput<typeof spanSchema>;

const traceSchema = v.object({
  repository: v.string(),
  pr: v.number(),
  /** 題の記録が無ければ null */
  title: v.nullable(v.string()),
  /** 費用の記録が無ければ null（かからなかったとは読めない） */
  cost_usd: v.nullable(v.number()),
  /** 上限を超えたので省いた、AI の呼び出しと道具の数 */
  dropped_spans: v.number(),
  spans: v.array(spanSchema),
});
export type Trace = v.InferOutput<typeof traceSchema>;

export const traceQuery = (account: string, repository: string, pr: number) =>
  queryOptions({
    queryKey: ["account", account, "trace", repository, pr],
    queryFn: async () => {
      const asked = new URLSearchParams({ repository, pr: String(pr) });
      return v.parse(traceSchema, await request(accountPath(account, `trace?${asked}`)));
    },
  });
