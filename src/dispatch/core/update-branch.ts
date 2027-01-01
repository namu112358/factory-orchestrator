import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import type { Action } from "../../flow/core/types.ts";
import { issueOfBranch, ownPull } from "../../github/core/github.ts";
import { pullShape, read } from "../../github/core/schema.ts";
import { DEFAULT_NAMING, type Naming } from "../../repository/core/naming.ts";

const createdShape = v.object({ sha: v.string() });
const commitShape = v.object({ tree: createdShape });

const UpdateBranchRequestSchema = record({
  kind: v.literal("update-branch"),
  issue: positiveInt,
  pr: positiveInt,
  sha: v.pipe(v.string(), v.regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u)),
  /** 取り込むものが無いので、空の commit で頭を替える */
  empty: v.optional(v.boolean()),
  /** 付かない門のチェックを始めさせ直す頼み。門がそろうまで Ready にしないので、draft でも書く */
  gates: v.optional(v.boolean()),
  /** 下の層がもうマージされた、積む回の PR の頼み。作ったばかりの PR は draft なので、draft でも書く */
  stacked: v.optional(v.boolean()),
});

/**
 * 列から外れた AI が作った PR に土台を取り込む頼み（GitHub への写しのキューの中身。src/director/core/requeue.ts）。受け手は、PR がまだ
 * Issue のブランチで開いていて、頭の commit が sha のとき（gates・stacked でなければ、draft でないときも）だけ取り込む
 */
export type UpdateBranchRequest = v.InferOutput<typeof UpdateBranchRequestSchema>;

export const updateBranchRequestOf = (
  a: Extract<Action, { type: "update-branch" }>,
): UpdateBranchRequest => ({
  kind: "update-branch",
  issue: a.issue,
  pr: a.pr,
  sha: a.sha,
  empty: a.empty,
  gates: a.gates,
});

export function isUpdateBranchRequest(x: unknown): x is UpdateBranchRequest {
  return v.is(UpdateBranchRequestSchema, x);
}

/** `GET /repos/{owner}/{repo}/pulls/{n}` の答えから、取り込んでよいかを決める。stale は古い頼み（取り込まずに捨てる） */
export function updateBranchCheck(
  request: UpdateBranchRequest,
  pull: unknown,
  naming: Naming = DEFAULT_NAMING,
): "go" | "stale" {
  const r = read(pullShape, pull);
  if (r === null || r.state !== "open" || !ownPull(r)) return "stale";
  const draftToo = request.gates === true || request.stacked === true;
  if (r.draft === true && !draftToo) return "stale";
  if (issueOfBranch(r.head.ref, naming) !== request.issue) return "stale";
  return r.head.sha === request.sha ? "go" : "stale";
}

/**
 * `PUT /pulls/{n}/update-branch` の答えの状態の読み方。422 は、頭が expected_head_sha と違う・もう追いついている・衝突して
 * 取り込めない。空の commit では、頭が替わっていて早送りにならない（どれも、この頼みでは進めない。plan が次の見直しで決め直す）
 */
export function updateBranchStale(status: number): boolean {
  return status === 422;
}

/** `GET /git/commits/{sha}` の答えの tree（同じ tree で commit を作れば、中身を変えずに頭だけ替わる） */
export const treeOf = (commit: unknown): string | null =>
  read(commitShape, commit)?.tree.sha ?? null;

/** `POST /git/commits` の答えの sha */
export const shaOf = (created: unknown): string | null => read(createdShape, created)?.sha ?? null;

export const EMPTY_COMMIT_MESSAGE =
  "chore: 付かなかった必須のチェックを始めさせ直す（空の commit）";

export const branchOf = (pull: unknown): string => read(pullShape, pull)?.head.ref ?? "";
