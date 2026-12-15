import { forwardPending } from "./forward.ts";
import { handleGithub, handleSignal } from "./ingest.ts";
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
} satisfies ExportedHandler<Env>;
