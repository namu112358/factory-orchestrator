import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, admin, request } from "./api.ts";

const proposalSchema = v.object({
  issue: v.number(),
  text: v.string(),
  author: v.nullable(v.string()),
  updated_at: v.number(),
});
export type Proposal = v.InferOutput<typeof proposalSchema>;

const policiesSchema = v.object({
  repositories: v.array(
    v.object({
      repository: v.string(),
      admin,
      proposals: v.array(proposalSchema),
    }),
  ),
});

export const policiesQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "policies"],
    queryFn: async () => v.parse(policiesSchema, await request(accountPath(account, "policies"))),
  });

const approvedSchema = v.object({
  /** Issue へのコメントまで書けたか。書けていなくても、承認は有効 */
  commented: v.boolean(),
});

/** text は、画面に出ていた文。今の案と違えば 409 */
export const approvePolicy = async (
  account: string,
  body: { repository: string; issue: number; text: string },
) =>
  v.parse(
    approvedSchema,
    await request(accountPath(account, "policies"), { method: "POST", body }),
  );
