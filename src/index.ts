import { DurableObject } from "cloudflare:workers";

export class Director extends DurableObject<Env> {}

export default {
  async fetch(request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/health") {
      return Response.json({ status: "ok" });
    }
    return Response.json({ error: "見つかりません" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
