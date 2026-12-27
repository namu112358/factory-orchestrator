import type { Action } from "../flow/core/types.ts";
import { type AssignRequest, assignRequestOf } from "./core/assign.ts";
import {
  type CommentRequest,
  type FireRequest,
  type LabelSync,
  type ReadyRequest,
  readyRequestOf,
  type StatusRequest,
} from "./core/dispatch.ts";
import { type UpdateBranchRequest, updateBranchRequestOf } from "./core/update-branch.ts";

/** 起動の依頼のキューの名前（wrangler.jsonc の queues。1 つめのリポジトリの名前。受け手は名前の終わりで見分ける: src/repository/core/queues.ts） */
export const FIRE_QUEUE_NAME = "routines-metrics-fire";
/** GitHub への写しのキューの名前（wrangler.jsonc の queues。1 つめのリポジトリの名前。受け手は名前の終わりで見分ける: src/repository/core/queues.ts） */
export const GITHUB_SYNC_QUEUE_NAME = "routines-metrics-github-sync";

type SyncMessage =
  | LabelSync
  | ReadyRequest
  | StatusRequest
  | CommentRequest
  | UpdateBranchRequest
  | AssignRequest;

type SyncAction = Exclude<Action, { type: "fire" }>;

/** GitHub への写しのキューに積む中身。送らないものは null */
const SYNC_MESSAGES: {
  [T in SyncAction["type"]]: (a: Extract<SyncAction, { type: T }>) => SyncMessage | null;
} = {
  ready: readyRequestOf,
  status: (a) => ({ kind: "status", issue: a.issue, name: a.name }),
  comment: (a) => ({ kind: "comment", issue: a.issue, run: a.run, body: a.body }),
  "update-branch": updateBranchRequestOf,
  assign: assignRequestOf,
  label: (a) => {
    if (a.seq !== undefined) return { issue: a.issue, add: a.add, remove: a.remove, seq: a.seq };
    console.error("番号の無いラベルの写しは送りません", a);
    return null;
  },
};

function syncMessageOf(a: SyncAction): SyncMessage | null {
  const build = SYNC_MESSAGES[a.type] as (action: SyncAction) => SyncMessage | null;
  return build(a);
}

/**
 * 影でないとき（`DIRECTOR_MODE` が "live"）に、オーケストレーターが決めた「すること」をキューに送る口。
 * Routine の起動の依頼は FIRE_QUEUE へ、ラベルの写しと PR を Ready にする頼みは GITHUB_SYNC_QUEUE へ送る。
 * オーケストレーターは、ここが例外を投げたとき（キューに渡せたかが分からない）同じ「すること」をもう一度渡す。受け手が重複を捨てる
 * （起動は Issue・回・仕事で 1 回だけ。ラベルの写しは何度しても結果が同じ）。D1 に書けないだけなら、送り直さない。
 * オーケストレーターは 1 回に 50 行の記録から集めて渡すので、sendBatch の上限（100 件）に当たらない。
 */
export async function sendActions(env: Env, actions: readonly Action[]): Promise<void> {
  const fires: MessageSendRequest<FireRequest>[] = [];
  const syncs: MessageSendRequest<SyncMessage>[] = [];
  for (const a of actions) {
    if (a.type === "fire") {
      fires.push({ body: { issue: a.issue, run: a.run, job: a.job } });
      continue;
    }
    const body = syncMessageOf(a);
    if (body !== null) syncs.push({ body });
  }
  if (fires.length > 0) await env.FIRE_QUEUE.sendBatch(fires);
  if (syncs.length > 0) await env.GITHUB_SYNC_QUEUE.sendBatch(syncs);
}
