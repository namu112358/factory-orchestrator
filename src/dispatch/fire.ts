import { isShadow, type FireResult } from "../director/contract.ts";
import { routePrefix } from "../repository/core/registry.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import {
  classifyFireStatus,
  DEFAULT_RETRY_AFTER_SECONDS,
  fireRateLimit,
  fireText,
  isFireRequest,
  parseFireResponse,
  retryAfterSeconds,
  type FireRequest,
} from "./core/dispatch.ts";
import { portOf } from "./core/ports.ts";
import { defaultDeps, type Deps, type FireDirector } from "./deps.ts";
import { CALL_TIMEOUT_MS } from "./github-call.ts";
import { portBookOf } from "./ports.ts";
import { withStoredPorts } from "./stored-ports.ts";

/** `/fire` に付ける API の版 */
const ANTHROPIC_VERSION = "2023-06-01";

/**
 * 起動の依頼の受け手。オーケストレーターに始めてよいかを聞き、`/fire` を呼び、結果を渡す。
 * 影（`DIRECTOR_MODE` が "live" でない）のときは、live の間に積まれて遅れて届いた依頼でも `/fire` を呼ばず、
 * 捨てたことをオーケストレーターに残して受け取る（止めるつもりで影へ戻したときに、外へ出さないため）。
 * 429 は Retry-After の時間だけ遅らせて受け直す（依頼は消さない）。5xx・通信の失敗は、オーケストレーターが決める間を空けて受け直す。
 * オーケストレーターが起動をあきらめた・もう起動した・その回をもう待っていない依頼は、受け取って終える。
 */
export async function handleFireBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  deps: Partial<Deps> & { director?: FireDirector } = {},
): Promise<void> {
  const d = { ...defaultDeps(), ...deps };
  const director = deps.director ?? directorOf(env);
  for (const message of batch.messages) {
    if (!isFireRequest(message.body)) {
      console.error("起動の依頼の形が合いません", message.id);
      message.ack();
      continue;
    }
    try {
      if (isShadow(env.DIRECTOR_MODE)) {
        console.warn("影なので、起動の依頼を呼ばずに捨てます", message.body);
        await director.dropFire(message.body);
        message.ack();
        continue;
      }
      await fireOne(message as Message<FireRequest>, env, director, d);
    } catch (error) {
      console.error("起動の依頼を処理できませんでした", message.id, error);
      message.retry({ delaySeconds: DEFAULT_RETRY_AFTER_SECONDS });
    }
  }
}

async function fireOne(
  message: Message<FireRequest>,
  env: Env,
  director: FireDirector,
  d: Deps,
): Promise<void> {
  const request = message.body;
  const begin = await director.beginFire(request);
  if (!begin.go) {
    if (begin.reason === "busy") message.retry({ delaySeconds: begin.retryAfterSeconds });
    else message.ack();
    return;
  }
  const result = await callFire(env, request, begin, d);
  const outcome = await director.fireResult(request, {
    ...result,
    attemptId: begin.attemptId,
    port: begin.port,
  });
  if (outcome.delaySeconds === null) message.ack();
  else message.retry({ delaySeconds: outcome.delaySeconds });
}

/** 登録した口を読めないのは一時のこと。口を使い切らずに、受け直させる */
async function targetOf(
  env: Env,
  port: string,
): Promise<ReturnType<typeof portOf> | "unavailable"> {
  try {
    return portOf(port, portBookOf(await withStoredPorts(env)));
  } catch (error) {
    console.error("起動の口を読めませんでした", error);
    return "unavailable";
  }
}

/**
 * `/fire` を 1 回呼ぶ。送り先とトークンは、オーケストレーターが決めた起動の口（port）から引く。口・`/claim` の送り先が置かれていなければ
 * （オーケストレーターが決めた後に設定が変わったなど）、やり直しても無駄な失敗にする（オーケストレーターは、その口を使い切って次の口に移る）
 */
async function callFire(
  env: Env,
  request: FireRequest,
  { port, claimToken }: { port: string; claimToken: string },
  d: Deps,
): Promise<FireResult> {
  const calledAt = d.now();
  const target = await targetOf(env, port);
  if (target === "unavailable" || !target || !env.WORKER_PUBLIC_URL) {
    const retryable = target === "unavailable";
    if (!retryable) {
      console.error("`/fire` の送り先・トークン・Worker の URL のどれかが置かれていません");
    }
    return { kind: "error", retryable, calledAt, httpStatus: null };
  }
  const { url, token } = target;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "anthropic-version": ANTHROPIC_VERSION,
    "content-type": "application/json",
  };
  if (env.ROUTINE_FIRE_BETA) headers["anthropic-beta"] = env.ROUTINE_FIRE_BETA;
  const claimUrl = new URL(`${routePrefix(env)}/claim`, env.WORKER_PUBLIC_URL).href;
  let response: Response;
  try {
    response = await d.fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: fireText({
          issue: request.issue,
          run: request.run,
          repository: repositoryOf(env),
          claimUrl,
          claimToken,
        }),
      }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (error) {
    console.error("`/fire` を呼べませんでした", error);
    return { kind: "error", retryable: true, calledAt, httpStatus: null };
  }
  const kind = classifyFireStatus(response.status);
  const httpStatus = response.status;
  // 上限に関わるヘッダーは、応答を受けたらどの結果でも残す（許可リストの名前だけ）
  const rateLimit = fireRateLimit(response.headers, d.now());
  if (kind === "fired") {
    const body: unknown = await response.json().catch(() => null);
    return { kind: "fired", ...parseFireResponse(body), calledAt, httpStatus, rateLimit };
  }
  await response.body?.cancel();
  if (kind === "rate-limited") {
    const delaySeconds = retryAfterSeconds(response.headers.get("retry-after"), d.now());
    return { kind: "rate-limited", delaySeconds, calledAt, httpStatus, rateLimit };
  }
  console.error("`/fire` が失敗を返しました", response.status);
  return { kind: "error", retryable: kind === "retry", calledAt, httpStatus, rateLimit };
}
