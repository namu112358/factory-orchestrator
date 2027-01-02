import * as v from "valibot";

import { isShadow } from "../director/contract.ts";
import { record } from "../flow/core/schema.ts";
import { readAutoStage } from "../repository/auto-stage.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { readSweep, type ReconcileEnv } from "./sweep.ts";

/**
 * 段階を「広い」にしたか、1 日に自動で始める数の上限を増やしたときに、たまっている Issue をすぐに見直しに積む
 * （docs/design/director.md の「自動のリファインメント」）。届かない・読めないときは、毎時の突き合わせが拾う
 */
const startSweep = record({ kind: v.literal("start-sweep") });
export type StartSweepRequest = v.InferOutput<typeof startSweep>;

/** オーケストレーターが台帳を読み直す間（src/director/scope.ts の 30 秒）より後に届ける。早いと、前の設定で見直して終わる */
const DELAY_SECONDS = 35;

const lastChange = (env: ReconcileEnv): Promise<number | null> =>
  env.DB.prepare(
    `SELECT MAX(at) AS at FROM (
       SELECT MAX(changed_at) AS at FROM auto_start_changes WHERE lower(repository) = ?1
       UNION ALL
       SELECT MAX(changed_at) FROM review_target_changes WHERE lower(repository) = ?1
     )`,
  )
    .bind(repositoryOf(env).toLowerCase())
    .first<number>("at");

/** POST /starts: 鍵が無いので、要求の中身は読まず、D1 に残った変更 1 つにつき 1 回だけ積む */
export async function handleStarts(env: ReconcileEnv): Promise<Response> {
  if (isShadow(env.DIRECTOR_MODE) || (await readAutoStage(env)) !== "wide") {
    return Response.json({ queued: false });
  }
  try {
    const at = await lastChange(env);
    const queued = at !== null && (await directorOf(env).takeChange("start", at));
    const body: StartSweepRequest = { kind: "start-sweep" };
    if (queued) await env.GITHUB_SYNC_QUEUE.sendBatch([{ body, delaySeconds: DELAY_SECONDS }]);
    return Response.json({ queued });
  } catch (error) {
    console.error("Issue を見直す頼みを積めませんでした", error);
    return Response.json({ error: "積めませんでした" }, { status: 503 });
  }
}

/** 見直す頼みを受けたら true */
export async function handleStartSweep(
  message: Message<unknown>,
  env: ReconcileEnv,
): Promise<boolean> {
  if (!v.is(startSweep, message.body)) return false;
  try {
    if (!isShadow(env.DIRECTOR_MODE) && (await readAutoStage(env)) === "wide") {
      const { sweep, status, detail } = await readSweep(env, fetch, Date.now());
      if (status !== "ok") console.error("Issue の一覧を読めませんでした", detail);
      // 一覧を渡すと、変わっていない Issue を飛ばす。設定が替わると、Issue が同じでも答えが変わる
      await directorOf(env).planSweep(sweep);
    }
  } catch (error) {
    console.error("Issue を見直しに積めませんでした", error);
  }
  message.ack();
  return true;
}
