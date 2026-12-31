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

const approvalSchema = v.object({
  id: v.string(),
  issue: v.number(),
  text: v.string(),
  approved_by: v.string(),
  approved_at: v.number(),
  expires_at: v.number(),
  /** Issue に書いたコメントの番号。まだ書けていなければ null */
  comment_id: v.nullable(v.number()),
  /** 取り消しも期限切れもしていない */
  active: v.boolean(),
});
export type Approval = v.InferOutput<typeof approvalSchema>;

const policiesSchema = v.object({
  repositories: v.array(
    v.object({
      repository: v.string(),
      admin,
      proposals: v.array(proposalSchema),
      approvals: v.array(approvalSchema),
    }),
  ),
});
type Policies = v.InferOutput<typeof policiesSchema>;
export type RepositoryPolicies = Policies["repositories"][number];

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

export const revokePolicy = (account: string, id: string): Promise<unknown> =>
  request(accountPath(account, "policies"), { method: "DELETE", body: { id } });

export const findApproval = (all: Policies | undefined, id: string | undefined) =>
  all?.repositories.flatMap((r) => r.approvals).find((a) => a.id === id);

export const withoutApproval = (all: Policies, { id }: Pick<Approval, "id">): Policies => ({
  repositories: all.repositories.map((r) => ({
    ...r,
    approvals: r.approvals.filter((a) => a.id !== id),
  })),
});
