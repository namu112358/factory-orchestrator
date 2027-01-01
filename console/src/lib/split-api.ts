import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, request } from "./api.ts";

const workSchema = v.object({
  goal: v.string(),
  tasks: v.array(v.string()),
  acceptance: v.array(v.string()),
});
export type SplitWork = v.InferOutput<typeof workSchema>;

const splitSchema = v.object({
  issue: v.number(),
  /** 控えに無い Issue では null */
  title: v.nullable(v.string()),
  /** 案の番号 */
  plan: v.string(),
  proposed_at: v.number(),
  children: v.array(
    v.object({
      ...workSchema.entries,
      key: v.string(),
      title: v.string(),
      /** 先に終わる必要のある子の key */
      after: v.array(v.string()),
      risk: v.string(),
      effort: v.string(),
    }),
  ),
  /** 元の Issue に残す仕事。無ければ、元の Issue は Epic になる */
  rest: v.nullable(workSchema),
  /** 元の受入条件を、どの子（rest なら元の Issue）が満たすか */
  covers: v.array(v.object({ criterion: v.string(), by: v.array(v.string()) })),
});
export type Split = v.InferOutput<typeof splitSchema>;

const splitsSchema = v.object({
  repositories: v.array(v.object({ repository: v.string(), splits: v.array(splitSchema) })),
});
type Splits = v.InferOutput<typeof splitsSchema>;

export const splitsOf = (all: Splits | undefined, repository: string): readonly Split[] =>
  all?.repositories.find((r) => r.repository === repository)?.splits ?? [];

export const splitsQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "splits"],
    queryFn: async () => v.parse(splitsSchema, await request(accountPath(account, "splits"))),
  });
