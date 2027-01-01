import { isShadow } from "../director/contract.ts";
import {
  CHECKS_PASSED_DELAY_SECONDS,
  changedChecksSha,
  type ChecksPassedRequest,
} from "../github/core/checks-passed.ts";
import { namingOf } from "../repository/naming.ts";
import { directorOf } from "../repository/scope.ts";
import type { OpenedEvent } from "./event-records.ts";

/** オーケストレーターに聞けなければ、まとめずに頼む（古い success を残すより、判定が増えるほうがよい） */
async function opensWindow(env: Env, sha: string, delivery: string): Promise<boolean> {
  const director = directorOf(env);
  try {
    return await director.openCheckWindow(sha);
  } catch (error) {
    console.error("付いたチェックの判定をまとめられませんでした", delivery, sha, error);
    return true;
  }
}

/** 積み直しはオーケストレーターに任せる。届かなければ、次の出来事か毎時の突き合わせがまた積む */
async function leaveToDirector(env: Env, sha: string, delivery: string): Promise<void> {
  const director = directorOf(env);
  try {
    await director.closeCheckWindow(sha);
  } catch (error) {
    console.error("付いたチェックの判定の積み直しを頼めませんでした", delivery, sha, error);
  }
}

/**
 * 付いたチェックが全部通ったかを、commit ごとに 1 分にまとめて判定し直す頼みを積む（出来事ごとに積むと、キューの操作が
 * 1 日に数万回増える）。積めなくても受け口は落とさない（オーケストレーターがアラームで積み直す）
 */
export async function askChecksPassed({
  env,
  event,
  payload,
  delivery,
}: OpenedEvent): Promise<void> {
  const appId = (env as { GITHUB_APP_ID?: string }).GITHUB_APP_ID;
  if (!appId || isShadow(env.DIRECTOR_MODE)) return;
  const sha = changedChecksSha(event, payload, { ...namingOf(env), appId });
  if (sha === null || !(await opensWindow(env, sha, delivery))) return;
  const body: ChecksPassedRequest = { kind: "checks-passed", sha };
  try {
    await env.GITHUB_SYNC_QUEUE.sendBatch([{ body, delaySeconds: CHECKS_PASSED_DELAY_SECONDS }]);
  } catch (error) {
    console.error("付いたチェックの判定を積めませんでした", delivery, sha, error);
    await leaveToDirector(env, sha, delivery);
  }
}
