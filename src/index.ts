import { DurableObject } from "cloudflare:workers";

import { handleGithub, handleSignal } from "./ingest.ts";

export class Director extends DurableObject<Env> {}

const ROUTES: Record<
  string,
  { method: string; handle: (request: Request, env: Env) => Promise<Response> | Response }
> = {
  "/health": { method: "GET", handle: () => Response.json({ status: "ok" }) },
  "/github": { method: "POST", handle: handleGithub },
  "/signal": { method: "POST", handle: handleSignal },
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
} satisfies ExportedHandler<Env>;
