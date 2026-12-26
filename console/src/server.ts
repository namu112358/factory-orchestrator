import handler from "@tanstack/react-start/server-entry";

import { type ConsoleEnv, handleConsole } from "../../src/console/worker.ts";

type Env = ConsoleEnv & { ASSETS: Fetcher };

const policy = (nonce: string): string =>
  [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self'",
    "font-src 'self'",
    "img-src https://avatars.githubusercontent.com",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action https://github.com",
    "frame-ancestors 'none'",
  ].join("; ");

async function asset(request: Request, env: Env): Promise<Response> {
  const found = await env.ASSETS.fetch(request);
  const response = new Response(found.body, found);
  response.headers.set("x-content-type-options", "nosniff");
  return response;
}

async function screen(request: Request): Promise<Response> {
  const nonce = crypto.getRandomValues(new Uint8Array(16)).toBase64();
  const made = await handler.fetch(request, { context: { nonce } });
  const response = new Response(made.body, made);
  response.headers.set("cache-control", "no-store");
  response.headers.set("content-security-policy", policy(nonce));
  response.headers.set("x-content-type-options", "nosniff");
  response.headers.set("referrer-policy", "no-referrer");
  return response;
}

const isAsset = (request: Request): boolean => new URL(request.url).pathname.startsWith("/assets/");

/**
 * 管理画面の Worker の入り口。静的なファイルも Worker を通すので（wrangler.console.jsonc の run_worker_first）、
 * 画面もスクリプトも、Cloudflare Access の印を確かめた後にだけ返る
 */
export default {
  fetch: (request, env) =>
    handleConsole(request, env, {
      screen: (asked) => (isAsset(asked) ? asset(asked, env) : screen(asked)),
    }),
} satisfies ExportedHandler<Env>;
