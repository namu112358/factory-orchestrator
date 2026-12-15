import {
  FIRE_QUEUE_NAME,
  GITHUB_SYNC_QUEUE_NAME,
  handleFireBatch,
  handleGithubSyncBatch,
} from "./dispatch.ts";
import { forwardPending } from "./forward.ts";
import { handleGithub, handleSignal } from "./ingest.ts";
import { handleClaim, handleDone } from "./routine.ts";
import { handleState } from "./state.ts";

export { Director } from "./director.ts";

const ROUTES: Record<
  string,
  { method: string; handle: (request: Request, env: Env) => Promise<Response> | Response }
> = {
  "/health": { method: "GET", handle: () => Response.json({ status: "ok" }) },
  "/github": { method: "POST", handle: handleGithub },
  "/signal": { method: "POST", handle: handleSignal },
  "/state": { method: "GET", handle: handleState },
  "/claim": { method: "POST", handle: handleClaim },
  "/done": { method: "POST", handle: handleDone },
};

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    const route = Object.hasOwn(ROUTES, pathname) ? ROUTES[pathname] : undefined;
    if (!route) return Response.json({ error: "見つかりません" }, { status: 404 });
    if (request.method !== route.method) {
      return Response.json(
        { error: "その方法は受けません" },
        { status: 405, headers: { allow: route.method } },
      );
    }
    return route.handle(request, env);
  },

  /** 毎時: まだ指揮に渡せていない出来事を渡し直す（GitHub との突き合わせは、まだ無い） */
  async scheduled(_controller, env): Promise<void> {
    const result = await forwardPending(env);
    if (result.failed) throw new Error("まだ指揮に渡せていない出来事が残っています");
  },

  /** キューの受け手: 起動の依頼は `/fire` を呼び、GitHub への写しはラベルを付け外しする */
  async queue(batch, env): Promise<void> {
    if (batch.queue === FIRE_QUEUE_NAME) return handleFireBatch(batch, env);
    if (batch.queue === GITHUB_SYNC_QUEUE_NAME) return handleGithubSyncBatch(batch, env);
    throw new Error(`知らないキューです: ${batch.queue}`);
  },
} satisfies ExportedHandler<Env>;
