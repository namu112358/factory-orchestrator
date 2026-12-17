import { handleAxiomBatch } from "./axiom.ts";
import { handleBoard } from "./board.ts";
import { queueKind } from "./core/queues.ts";
import { readRowids } from "./d1-usage.ts";
import { handleFireBatch, handleGithubSyncBatch } from "./dispatch.ts";
import { forwardPendingSafely } from "./forward.ts";
import { handleHealth } from "./health.ts";
import { handleGithub, handleSignal } from "./ingest.ts";
import { handleOtlpLogs, handleOtlpMetrics, handleOtlpTraces } from "./otlp.ts";
import { recordReconcile, runReconcile } from "./reconcile.ts";
import { recordRejection, reject, rejectJson } from "./rejection.ts";
import { handleClaim, handleDone, handleOwner } from "./routine.ts";
import { handleSlackRequest } from "./slack-action.ts";
import { handleSlackBatch, runDigest } from "./slack.ts";
import { handleState } from "./state.ts";

export { Director } from "./director.ts";

const ROUTES: Record<
  string,
  {
    method: string;
    handle: (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response> | Response;
  }
> = {
  "/health": { method: "GET", handle: handleHealth },
  "/github": { method: "POST", handle: (request, env) => handleGithub(request, env) },
  "/signal": { method: "POST", handle: handleSignal },
  "/state": { method: "GET", handle: handleState },
  "/board": { method: "GET", handle: handleBoard },
  "/claim": { method: "POST", handle: handleClaim },
  "/done": { method: "POST", handle: handleDone },
  "/owner": { method: "POST", handle: handleOwner },
  "/slack": {
    method: "POST",
    // 入力欄を開いた後の中身の書き込み（GitHub を読む）は、答えを返した後に回す（Slack は 3 秒で待つのをやめる）
    handle: (request, env, ctx) =>
      handleSlackRequest(request, env, { waitUntil: (p) => ctx.waitUntil(p) }),
  },
  "/otlp/v1/logs": { method: "POST", handle: handleOtlpLogs },
  "/otlp/v1/metrics": { method: "POST", handle: handleOtlpMetrics },
  "/otlp/v1/traces": { method: "POST", handle: handleOtlpTraces },
};

async function respond(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);
  const route = Object.hasOwn(ROUTES, pathname) ? ROUTES[pathname] : undefined;
  if (!route) return rejectJson("見つかりません", 404, "not-found");
  if (request.method !== route.method) {
    return reject(
      Response.json(
        { error: "その方法は受けません" },
        { status: 405, headers: { allow: route.method } },
      ),
      "bad-method",
    );
  }
  return route.handle(request, env, ctx);
}

export default {
  /**
   * 断った応答（4xx）は、返した後で rejected_requests に数を残す（`src/rejection.ts`。書き込みの失敗は応答を変えない）。
   */
  async fetch(request, env, ctx): Promise<Response> {
    const response = await respond(request, env, ctx);
    ctx.waitUntil(recordRejection(env, request, response, Date.now()));
    return response;
  },

  /**
   * 毎時: 表ごとの rowid の最大を読み（1 日の書き込みの見積もりの目印。src/d1-usage.ts）、まだ指揮に渡せていない出来事を渡し直し、開いている Issue と台帳の Issue を見直しに積む（src/reconcile.ts）。
   * 続けて、人待ちの Issue を人ごとにまとめて Slack に出す（src/slack.ts。失敗しても突き合わせの記録は残す）
   */
  async scheduled(controller, env): Promise<void> {
    const startedAt = Date.now();
    // 1 日の書き込みの見積もりの目印は、書く前に読む（読めなければ残さない）
    const rowids = await readRowids(env.DB).catch((error: unknown) => {
      console.error("表ごとの rowid を読めませんでした", error);
      return null;
    });
    // 渡し直しが落ちても（受け箱を読めないなど）、突き合わせは続ける
    const forward = await forwardPendingSafely(env);
    const result = await runReconcile(env);
    if (result.status !== "ok")
      console.error("突き合わせをしませんでした", result.status, result.detail);
    try {
      const metas = result.status === "ok" ? (result.issueMeta ?? []) : null;
      const made = await runDigest(env, controller.scheduledTime, metas);
      if (made.status === "no-github")
        console.warn("Issue の姿を読めなかったので、まとめを出しません");
    } catch (error) {
      console.error("人待ちのまとめを出せませんでした", error);
    }
    try {
      await recordReconcile(env, controller.scheduledTime, startedAt, result, forward, rowids);
    } catch (error) {
      // D1 に書けなくても、突き合わせ（見直しに積む）は済んでいる。記録は落とす
      console.error("突き合わせの記録を D1 に書けませんでした", error);
    }
  },

  /**
   * キューの受け手: 起動の依頼は `/fire` を呼び、GitHub への写しはラベルを付け外しし、人待ちの知らせは Slack に送る。
   * OTel の細かい記録は Axiom へ送る（src/axiom.ts）。
   * キューの名前はリポジトリごとに違うので、名前の終わりで見分ける（src/core/queues.ts）
   */
  async queue(batch, env): Promise<void> {
    const kind = queueKind(batch.queue);
    if (kind === "fire") return handleFireBatch(batch, env);
    if (kind === "github-sync") return handleGithubSyncBatch(batch, env);
    if (kind === "slack") return handleSlackBatch(batch, env);
    if (kind === "axiom") return handleAxiomBatch(batch, env);
    throw new Error(`知らないキューです: ${batch.queue}`);
  },
} satisfies ExportedHandler<Env>;
