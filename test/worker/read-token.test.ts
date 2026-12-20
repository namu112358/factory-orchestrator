/**
 * GitHub を読むトークンの決め方（GitHub App があれば App、無ければ GITHUB_READ_TOKEN）。鍵と値はすべて作り物。
 */
import { beforeEach, describe, expect, it } from "vitest";

import { forgetReadTokens, readToken, type ReadTokenEnv } from "../../src/github/read-token.ts";

const NOW = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;

const pem = async (): Promise<string> => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  let binary = "";
  for (const b of der) binary += String.fromCodePoint(b);
  return `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----`;
};

/** 偽の GitHub。呼ばれた URL を残す */
const fake = (opts: { installation?: number; token?: number } = {}) => {
  const asked: string[] = [];
  let made = 0;
  const fetcher = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    if (!String(new Headers(init?.headers).get("authorization")).startsWith("Bearer ey"))
      return Promise.resolve(new Response("{}", { status: 401 }));
    if (url.endsWith("/installation"))
      return Promise.resolve(Response.json({ id: 42 }, { status: opts.installation ?? 200 }));
    made++;
    return Promise.resolve(
      Response.json(
        { token: `app-token-${made}`, expires_at: new Date(NOW + HOUR).toISOString() },
        { status: opts.token ?? 201 },
      ),
    );
  }) as typeof fetch;
  return { asked, fetcher };
};

const app = async (extra: Partial<ReadTokenEnv> = {}): Promise<ReadTokenEnv> => ({
  GITHUB_APP_ID: "12345",
  GITHUB_APP_PRIVATE_KEY: await pem(),
  GITHUB_REPOSITORY: "example-owner/example-app",
  ...extra,
});

beforeEach(() => forgetReadTokens());

describe("readToken", () => {
  it("App の値が無ければ、GitHub を呼ばずに GITHUB_READ_TOKEN を返す", async () => {
    const api = fake();
    expect(await readToken({ GITHUB_READ_TOKEN: "pat" }, api.fetcher, NOW)).toBe("pat");
    expect(await readToken({}, api.fetcher, NOW)).toBeUndefined();
    expect(api.asked).toEqual([]);
  });

  it("App があれば、見るリポジトリのインストールのトークンを作り、切れる前まで使い回す", async () => {
    const api = fake();
    const env = await app({ GITHUB_READ_TOKEN: "pat" });
    expect(await readToken(env, api.fetcher, NOW)).toBe("app-token-1");
    expect(api.asked).toEqual([
      "GET /repos/example-owner/example-app/installation",
      "POST /app/installations/42/access_tokens",
    ]);
    expect(await readToken(env, api.fetcher, NOW + 50 * 60_000)).toBe("app-token-1");
    expect(api.asked).toHaveLength(2);
    expect(await readToken(env, api.fetcher, NOW + 56 * 60_000), "切れる 5 分前から作り直す").toBe(
      "app-token-2",
    );
  });

  it("トークンを作れなければ GITHUB_READ_TOKEN に倒し、1 分は GitHub を呼び直さない", async () => {
    const api = fake({ installation: 404 });
    const env = await app({ GITHUB_READ_TOKEN: "pat" });
    expect(await readToken(env, api.fetcher, NOW)).toBe("pat");
    expect(await readToken(env, api.fetcher, NOW + 30_000)).toBe("pat");
    expect(api.asked).toEqual(["GET /repos/example-owner/example-app/installation"]);
    await readToken(env, api.fetcher, NOW + 61_000);
    expect(api.asked).toHaveLength(2);
  });

  it("App の値が片方だけ・鍵が読めないときも、GITHUB_READ_TOKEN に倒す", async () => {
    const api = fake();
    expect(
      await readToken({ GITHUB_APP_ID: "12345", GITHUB_READ_TOKEN: "pat" }, api.fetcher, NOW),
    ).toBe("pat");
    const broken = await app({ GITHUB_APP_PRIVATE_KEY: "鍵ではない", GITHUB_READ_TOKEN: "pat" });
    expect(await readToken(broken, api.fetcher, NOW)).toBe("pat");
    expect(api.asked).toEqual([]);
  });
});
