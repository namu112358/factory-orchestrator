import * as v from "valibot";

import { nonEmptyText, record } from "../../flow/core/schema.ts";
import { markedIssues } from "./main-ci-request.ts";

/**
 * 配った後の見張りが作る Issue の印と、GitHub への写しのキューに積む頼み。突き合わせ（reconcile）が積み、写しの受け手（dispatch）が
 * 書くので、共有の部品に置く
 */

/** 人だけが付ける priority:p0 は使わない */
export const DEPLOY_ISSUE_LABEL = "priority:p1";

/** 本文の 1 行め。土台の CI の印と同じにすると、CI が通ったときに閉じられる */
export const DEPLOY_ISSUE_MARKER = "<!-- routines-metrics:deploy-watch -->";

const MARKER = new RegExp(`^${DEPLOY_ISSUE_MARKER}$`, "u");

/** リファインメントが優先度を付け替えても見失わないように、ラベルは priority: のどれでもよい */
export const deployIssues = (json: unknown): number[] =>
  markedIssues(json, MARKER, (name) => name?.startsWith("priority:") ?? false);

const DeployIssueRequestSchema = record({
  kind: v.literal("deploy-issue"),
  title: nonEmptyText(256),
  body: nonEmptyText(65_536),
});

/** body の 1 行めは印 */
export type DeployIssueRequest = v.InferOutput<typeof DeployIssueRequestSchema>;

export function isDeployIssueRequest(x: unknown): x is DeployIssueRequest {
  return v.is(DeployIssueRequestSchema, x);
}
