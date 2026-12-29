/**
 * 見本の管理画面。組み立てた管理画面の Worker（console/dist/）を、手元の D1 と作り物のデータで動かす（docs/design/console.md）。
 *
 *   pnpm run build:console && pnpm run console:demo [--port 8788]
 *
 * Worker のコードは配るものと同じで、門（Access の印）も GitHub でのログインも通る。印は、前に立つこのサーバーが付ける。
 * Cloudflare にも GitHub にもつながない
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { createTestHarness } from "wrangler";

import { readArgs } from "./args.ts";
import {
  DEMO_GITHUB,
  DEMO_SECOND,
  DEMO_TEAM,
  demoAnswer,
  demoOutside,
  demoRows,
  DEMO_WORKER,
  type Row,
} from "./console-demo-data.ts";

const ROOT = join(import.meta.dirname, "..");
const AUD = "demo-aud";
/** Miniflare は、起きるときに Request.cf の見本を workers.cloudflare.com へ取りに行く。見本からは外へ出ない */
process.env["CLOUDFLARE_CF_FETCH_ENABLED"] = "false";
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;
const RSA = { modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) } as const;

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Access の代わり。開いている間ずっと使えるように、印は要求ごとに作る */
async function accessGate() {
  const pair = await crypto.subtle.generateKey({ ...RS256, ...RSA }, true, ["sign", "verify"]);
  const token = async (): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: DEMO_TEAM, aud: [AUD], sub: "demo", nbf: now - 10, exp: now + 600 };
    const signed = `${encode({ alg: "RS256", kid: "demo" })}.${encode(claims)}`;
    const mac = await crypto.subtle.sign(RS256, pair.privateKey, Buffer.from(signed));
    return `${signed}.${Buffer.from(mac).toString("base64url")}`;
  };
  return { token, publicKey: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

/** 起動用 API に封をする公開鍵。開ける人はいないので、秘密鍵は捨てる。ID の作り方は src/dispatch/port-crypto.ts と同じ */
async function portKey() {
  const algorithm = { name: "RSA-OAEP", hash: "SHA-256", ...RSA };
  const pair = await crypto.subtle.generateKey(algorithm, true, ["encrypt", "decrypt"]);
  const { kty, n = "", e = "" } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const keyId = createHash("sha256").update(`${n}.${e}`).digest("hex").slice(0, 16);
  return { keyId, publicJwk: JSON.stringify({ kty, n, e }) };
}

type Database = {
  prepare: (sql: string) => { bind: (...values: unknown[]) => { run: () => Promise<unknown> } };
};

async function fill(db: Database, rows: readonly Row[]): Promise<void> {
  for (const [sql, ...values] of rows) {
    await db
      .prepare(sql)
      .bind(...values)
      .run();
  }
}

/** GitHub の認可の画面の代わり。押す人の代わりに、すぐ code を付けて帰す */
function approve(url: URL, response: ServerResponse): void {
  const back = new URL(url.searchParams.get("redirect_uri") ?? "/", url);
  back.searchParams.set("code", "demo");
  back.searchParams.set("state", url.searchParams.get("state") ?? "");
  response.writeHead(302, { location: `${url.origin}${back.pathname}${back.search}` }).end();
}

type Harness = ReturnType<typeof createTestHarness>;

async function pass(
  server: Harness,
  asked: { url: URL; request: IncomingMessage; token: string },
  response: ServerResponse,
): Promise<void> {
  const { url, request, token } = asked;
  const headers: Record<string, string> = { "cf-access-jwt-assertion": token };
  for (const name of ["accept", "content-type", "cookie", "origin", "x-factory-console"]) {
    const value = request.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  const method = request.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? {} : { body: await buffer(request) };
  const answer = await server.fetch(url.href, { method, headers, redirect: "manual", ...body });
  const sent = Object.fromEntries(answer.headers);
  // 中身は fetch がほどいた後なので、包みと長さの印は写さない
  delete sent["content-encoding"];
  delete sent["content-length"];
  response.writeHead(answer.status, { ...sent, "set-cookie": answer.headers.getSetCookie() });
  response.end(Buffer.from(await answer.arrayBuffer()));
}

/** Worker の fetch の相手。本体の Worker への頼みだけは、D1 に作り物の結果を置いて答える */
function fetchOf(server: Harness, accessKey: object): typeof fetch {
  const outside = demoOutside(accessKey);
  return async (input, init) => {
    const asked = new Request(input, init);
    if (asked.url.startsWith(`${DEMO_WORKER}/`)) {
      const { DB: db } = (await server.getWorker().getEnv()) as { DB: Database };
      await fill(db, demoAnswer(new URL(asked.url).pathname, Date.now()));
      return Response.json({ finished: true });
    }
    const sent = `${asked.headers.get("authorization") ?? ""} ${await asked.text()}`;
    return outside(new URL(asked.url), sent);
  };
}

export type Demo = { url: string; close: () => Promise<void> };

/** Worker の fetch はこのプロセスの fetch を通るので、閉じるまで差し替える */
export async function startDemo({ port = 0 }: { port?: number } = {}): Promise<Demo> {
  const [gate, key] = await Promise.all([accessGate(), portKey()]);
  const front = createServer();
  await new Promise<void>((done, fail) => {
    front.once("error", fail).listen(port, "127.0.0.1", done);
  });
  const origin = `http://localhost:${(front.address() as AddressInfo).port}`;
  const secrets = {
    ACCESS_TEAM_DOMAIN: DEMO_TEAM,
    ACCESS_AUD: AUD,
    CONSOLE_SESSION_KEY: crypto.randomUUID(),
    CONSOLE_ADMINS: "demo-user",
    GITHUB_APP_CLIENT_ID: "demo",
    GITHUB_APP_CLIENT_SECRET: "demo",
    GITHUB_APP_CLIENTS: `${DEMO_SECOND}:${DEMO_SECOND}:demo`,
    GITHUB_WEB_URL: `${origin}${DEMO_GITHUB}`,
  };
  const configPath = join(ROOT, "console", "dist", "server", "wrangler.json");
  const server = createTestHarness({ workers: [{ configPath, secrets }] });
  const realFetch = globalThis.fetch;
  const close = async (): Promise<void> => {
    globalThis.fetch = realFetch;
    front.closeAllConnections();
    front.close();
    await server.close();
  };
  try {
    await server.listen();
    globalThis.fetch = fetchOf(server, gate.publicKey);
    const worker = server.getWorker();
    await worker.applyD1Migrations("DB");
    const { DB: db } = (await worker.getEnv()) as { DB: Database };
    await fill(db, demoRows(key, Date.now()));
  } catch (error) {
    await close();
    throw error;
  }
  front.on("request", (request, response) => {
    const url = new URL(request.url ?? "/", origin);
    if (url.pathname === `${DEMO_GITHUB}/login/oauth/authorize`) {
      approve(url, response);
      return;
    }
    gate
      .token()
      .then((token) => pass(server, { url, request, token }, response))
      .catch((error: unknown) => {
        console.error(error);
        response.writeHead(500).end();
      });
  });
  return { url: origin, close };
}

if (import.meta.main) {
  const usage = "[--port 8788]";
  const { values } = readArgs({ options: { port: { type: "string", default: "8788" } } }, usage);
  const demo = await startDemo({ port: Number(values.port) });
  console.log(`見本の管理画面: ${demo.url}（止めるときは Ctrl+C）`);
  process.once("SIGINT", () => void demo.close());
}
