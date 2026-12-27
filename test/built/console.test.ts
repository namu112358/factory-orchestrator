/**
 * 組み立てた管理画面の Worker（console/dist/）。画面に埋め込まれるスクリプトが CSP で止まると画面の全部が動かないが、
 * 埋め込むのは TanStack Start なので、組み立てた後の答えでしか確かめられない
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const dist = join(import.meta.dirname, "..", "..", "console", "dist");
const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "aud-of-console";
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

type Worker = { fetch: (request: Request, env: unknown) => Promise<Response> };

const b64 = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

const env = {
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  CONSOLE_SESSION_KEY: "k".repeat(48),
  ASSETS: {
    fetch: (request: Request) =>
      Promise.resolve(new Response(`asset ${new URL(request.url).pathname}`)),
  },
};

const realFetch = globalThis.fetch;
let worker: Worker;
let token: string;

before(async () => {
  const pair = await crypto.subtle.generateKey(
    { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k" };
  const now = Date.now() / 1000;
  const claims = { iss: TEAM, aud: [AUD], exp: now + 600, nbf: now - 10, sub: "access-user-a" };
  const signed = `${b64({ alg: "RS256", kid: "k" })}.${b64({ ...claims, email: "a@example.invalid" })}`;
  const mac = await crypto.subtle.sign(RS256, pair.privateKey, Buffer.from(signed, "utf8"));
  token = `${signed}.${Buffer.from(mac).toString("base64url")}`;
  // Worker が外へ聞くのは、Access の公開鍵だけ
  globalThis.fetch = () => Promise.resolve(Response.json({ keys: [jwk] }));
  worker = ((await import(join(dist, "server", "index.js"))) as { default: Worker }).default;
});

after(() => {
  globalThis.fetch = realFetch;
});

const get = (path: string, signed = true): Promise<Response> =>
  worker.fetch(
    new Request(`https://console.example${path}`, {
      headers: signed ? { "cf-access-jwt-assertion": token } : {},
    }),
    env,
  );

describe("組み立てた管理画面", () => {
  it("埋め込みのスクリプトは、どれも CSP の nonce を持つ。nonce は要求ごとに変わる", async () => {
    const page = await get("/");
    assert.equal(page.status, 200);
    const csp = page.headers.get("content-security-policy") ?? "";
    for (const rule of [
      "default-src 'none'",
      "font-src 'self'",
      "img-src https://avatars.githubusercontent.com;",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ]) {
      assert.ok(csp.includes(rule), rule);
    }
    assert.ok(!csp.includes("unsafe-"), csp);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const nonce = /'nonce-([^']+)'/u.exec(csp)?.[1] ?? "";
    const html = await page.text();
    const inline = [...html.matchAll(/<script\b([^>]*)>/giu)]
      .map((m) => m[1] ?? "")
      .filter((attributes) => !/\bsrc=/iu.test(attributes));
    assert.ok(inline.length > 0, "埋め込みのスクリプトを拾えている");
    assert.ok(nonce !== "" && inline.every((a) => a.includes(`nonce="${nonce}"`)), html);
    assert.doesNotMatch(html, /<style|\sstyle=/iu, "CSP が止める、埋め込みの書式が無い");
    assert.ok(!(await get("/")).headers.get("content-security-policy")?.includes(nonce));
  });

  it("画面が読むファイルは組み立ての出力にあり、Access の印が無ければ返さない", async () => {
    const html = await (await get("/")).text();
    const files = [...new Set(html.match(/\/assets\/[\w.-]+/gu))];
    assert.ok(files.some((f) => f.endsWith(".js")) && files.some((f) => f.endsWith(".css")));
    const css = files.filter((f) => f.endsWith(".css"));
    for (const file of css) {
      const text = readFileSync(join(dist, "client", file), "utf8");
      assert.match(text, /url\(\/assets\/[^)]+\.woff2\)/u);
      assert.doesNotMatch(text, /url\(["']?data:font/u, "CSP が止める、埋め込みの書体が無い");
    }
    for (const file of files) {
      assert.ok(existsSync(join(dist, "client", file)), file);
      const served = await get(file);
      assert.equal(await served.text(), `asset ${file}`);
      assert.equal(served.headers.get("x-content-type-options"), "nosniff");
      assert.equal((await get(file, false)).status, 401);
    }
    assert.equal((await get("/", false)).status, 401);
  });
});
