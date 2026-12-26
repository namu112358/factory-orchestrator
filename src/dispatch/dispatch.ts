import type { Action } from "../flow/core/types.ts";
import {
  type CommentRequest,
  type FireRequest,
  type LabelSync,
  type ReadyRequest,
  readyRequestOf,
  type StatusRequest,
} from "./core/dispatch.ts";
import type { UpdateBranchRequest } from "./core/update-branch.ts";

/** 起動の依頼のキューの名前（wrangler.jsonc の queues。1 つめのリポジトリの名前。受け手は名前の終わりで見分ける: src/repository/core/queues.ts） */
export const FIRE_QUEUE_NAME = "routines-metrics-fire";
/** GitHub への写しのキューの名前（wrangler.jsonc の queues。1 つめのリポジトリの名前。受け手は名前の終わりで見分ける: src/repository/core/queues.ts） */
export const GITHUB_SYNC_QUEUE_NAME = "routines-metrics-github-sync";

/**
 * 影でないとき（`DIRECTOR_MODE` が "live"）に、オーケストレーターが決めた「すること」をキューに送る口。
 * Routine の起動の依頼は FIRE_QUEUE へ、ラベルの写しと PR を Ready にする頼みは GITHUB_SYNC_QUEUE へ送る。
 * オーケストレーターは、ここが例外を投げたとき（キューに渡せたかが分からない）同じ「すること」をもう一度渡す。受け手が重複を捨てる
 * （起動は Issue・回・仕事で 1 回だけ。ラベルの写しは何度しても結果が同じ）。D1 に書けないだけなら、送り直さない。
 * オーケストレーターは 1 回に 50 行の記録から集めて渡すので、sendBatch の上限（100 件）に当たらない。
 */
export async function sendActions(env: Env, actions: readonly Action[]): Promise<void> {
  const fires: MessageSendRequest<FireRequest>[] = [];
  const labels: MessageSendRequest<
    LabelSync | ReadyRequest | StatusRequest | CommentRequest | UpdateBranchRequest
  >[] = [];
  for (const a of actions) {
    if (a.type === "fire") fires.push({ body: { issue: a.issue, run: a.run, job: a.job } });
    else if (a.type === "ready") {
      labels.push({ body: readyRequestOf(a) });
    } else if (a.type === "status") {
      labels.push({ body: { kind: "status", issue: a.issue, name: a.name } });
    } else if (a.type === "comment") {
      labels.push({ body: { kind: "comment", issue: a.issue, run: a.run, body: a.body } });
    } else if (a.type === "update-branch") {
      labels.push({ body: { kind: "update-branch", issue: a.issue, pr: a.pr, sha: a.sha } });
    } else if (a.seq === undefined) console.error("番号の無いラベルの写しは送りません", a);
    else labels.push({ body: { issue: a.issue, add: a.add, remove: a.remove, seq: a.seq } });
  }
  if (fires.length > 0) await env.FIRE_QUEUE.sendBatch(fires);
  if (labels.length > 0) await env.GITHUB_SYNC_QUEUE.sendBatch(labels);
}
