import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { isOwnPull, issueOfBranch } from "../../github/core/github.ts";
import { DEFAULT_NAMING, type Naming } from "../../repository/core/naming.ts";

const UpdateBranchRequestSchema = record({
  kind: v.literal("update-branch"),
  issue: positiveInt,
  pr: positiveInt,
  sha: v.pipe(v.string(), v.regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u)),
});

/**
 * 列から外れた係の PR に土台を取り込む頼み（GitHub への写しのキューの中身。src/director/core/requeue.ts）。受け手は、PR がまだ
 * Issue のブランチで開いていて、draft でなく、頭の commit が sha のときだけ取り込む
 */
export type UpdateBranchRequest = v.InferOutput<typeof UpdateBranchRequestSchema>;

export function isUpdateBranchRequest(x: unknown): x is UpdateBranchRequest {
  return v.is(UpdateBranchRequestSchema, x);
}

const asRecord = (x: unknown): Record<string, unknown> | null =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : null;

/** `GET /repos/{owner}/{repo}/pulls/{n}` の答えから、取り込んでよいかを決める。stale は古い頼み（取り込まずに捨てる） */
export function updateBranchCheck(
  request: UpdateBranchRequest,
  pull: unknown,
  naming: Naming = DEFAULT_NAMING,
): "go" | "stale" {
  const r = asRecord(pull);
  const head = asRecord(r?.head);
  if (!r || r.state !== "open" || r.draft === true || !isOwnPull(r)) return "stale";
  if (issueOfBranch(head?.ref, naming) !== request.issue) return "stale";
  return head?.sha === request.sha ? "go" : "stale";
}

/**
 * `PUT /pulls/{n}/update-branch` の答えの状態の読み方。422 は、頭が expected_head_sha と違う・もう追いついている・衝突して
 * 取り込めない（どれも、この頼みでは進めない。plan が次の見直しで決め直す）
 */
export function updateBranchStale(status: number): boolean {
  return status === 422;
}
