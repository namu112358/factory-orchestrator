/**
 * 管理画面から作った GitHub App（D1 の github_apps）で動く Worker（src/dispatch/stored-app.ts）。鍵と値はすべて作り物
 */
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { publicPortKey, sealApp } from "../../src/dispatch/port-crypto.ts";
import { forgetStoredApps, withStoredApp } from "../../src/dispatch/stored-app.ts";
import { publishToConsole } from "../../src/dispatch/stored-ports.ts";
import worker from "../../src/index.ts";
import { testAppPem } from "./support/app-key.ts";
import { sign } from "./support/factory.ts";
import { newKey } from "./support/stored-port.ts";

const PEM = "-----BEGIN RSA PRIVATE KEY-----\ntest-not-a-real-key\n-----END RSA PRIVATE KEY-----";
const HOOK_SECRET = "test-stored-webhook-secret-K3";
const APP_ID = 424_242;

afterEach(async () => {
  vi.restoreAllMocks();
  forgetStoredApps();
  await env.DB.exec("DELETE FROM github_apps");
  await env.DB.exec("DELETE FROM fire_port_keys");
  await env.DB.exec("DELETE FROM worker_status");
  await env.DB.exec("DELETE FROM repositories");
});

/** 管理画面の Worker がするのと同じに、公開鍵で暗号にして行を足す */
const ACME = { account: "acme", appId: APP_ID };

async function store(publicJwk: string, at = ACME, row = at, pem = PEM) {
  const sealed = await sealApp((await publicPortKey(publicJwk))!, at, {
    pem,
    webhookSecret: HOOK_SECRET,
  });
  await env.DB.prepare(
    `INSERT INTO github_apps (account, app_id, slug, key_id, wrapped_key, iv, ciphertext,
       client_id, client_secret_iv, client_secret_ciphertext, updated_at, updated_by)
     VALUES (?, ?, 'factory-acme', ?, ?, ?, ?, 'Iv1.test', '', '', 0, 'boss')`,
  )
    .bind(row.account, row.appId, sealed.keyId, sealed.wrappedKey, sealed.iv, sealed.ciphertext)
    .run();
}

const bare = (privateJwk: string | undefined, extra: Record<string, string> = {}) =>
  ({
    ...env,
    GITHUB_ACCOUNT: "Acme",
    ...(privateJwk === undefined ? {} : { FIRE_PORTS_PRIVATE_KEY: privateJwk }),
    ...extra,
  }) as unknown as Env;

describe("D1 に登録した GitHub App", () => {
  it("App を置いていない Worker は、自分のアカウントの行を開けて、ID・秘密鍵・Webhook の秘密の値を重ねる", async () => {
    const key = await newKey();
    await store(key.publicJwk);
    const got = await withStoredApp(bare(key.privateJwk));
    expect(got).toMatchObject({
      GITHUB_APP_ID: String(APP_ID),
      GITHUB_APP_PRIVATE_KEY: PEM,
      GITHUB_WEBHOOK_SECRET: HOOK_SECRET,
    });
    const row = await env.DB.prepare("SELECT * FROM github_apps").first();
    expect(JSON.stringify(row)).not.toContain("test-not-a-real-key");
    expect(JSON.stringify(row)).not.toContain(HOOK_SECRET);
  });

  it("環境の値に App がある Worker・アカウントを置いていない Worker は、D1 を読まずに、今までどおり動く", async () => {
    const key = await newKey();
    await store(key.publicJwk);
    const prepare = vi.spyOn(env.DB, "prepare");
    const withApp = bare(key.privateJwk, { GITHUB_APP_ID: "1" });
    expect(await withStoredApp(withApp)).toBe(withApp);
    const nameless = { ...bare(key.privateJwk), GITHUB_ACCOUNT: "" } as unknown as Env;
    expect(await withStoredApp(nameless)).toBe(nameless);
    expect(prepare).not.toHaveBeenCalled();
  });

  it("開けない行（鍵が違う・ほかのアカウントの行に写した・App の ID を書き換えた）は使わない。鍵は記録に出さない", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const [mine, other] = [await newKey(), await newKey()];
    await store(other.publicJwk);
    const e = bare(mine.privateJwk);
    expect(await withStoredApp(e)).toBe(e);

    forgetStoredApps();
    await env.DB.exec("DELETE FROM github_apps");
    await store(
      mine.publicJwk,
      { account: "other", appId: APP_ID },
      { account: "acme", appId: APP_ID },
    );
    expect(await withStoredApp(e)).toBe(e);

    forgetStoredApps();
    await env.DB.exec("DELETE FROM github_apps");
    await store(mine.publicJwk, { account: "acme", appId: APP_ID }, { account: "acme", appId: 1 });
    expect(await withStoredApp(e)).toBe(e);
    expect(error.mock.calls.flat().join("\n")).not.toContain("test-not-a-real-key");
  });

  it("行は 1 分覚える。D1 を読めない間は、前に読めた App のまま動く", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await newKey();
    await store(key.publicJwk);
    const e = bare(key.privateJwk);
    await withStoredApp(e, 1000);
    await env.DB.exec("DELETE FROM github_apps");
    expect(await withStoredApp(e, 30_000), "1 分の間は読み直さない").toHaveProperty(
      "GITHUB_APP_ID",
    );
    const down = {
      ...e,
      DB: {
        prepare: () => {
          throw new Error("D1_ERROR: Network connection lost.");
        },
      },
    } as unknown as Env;
    expect(await withStoredApp(down, 120_000)).toHaveProperty("GITHUB_APP_ID");
    expect(await withStoredApp(e, 240_000), "行が消えたら、重ねない").toBe(e);
  });

  it("Webhook の署名は、登録した App の秘密の値で確かめる（環境の値の秘密の値では通さない）", async () => {
    const key = await newKey();
    await store(key.publicJwk);
    const send = async (secret: string) => {
      const body = JSON.stringify({ zen: "test" });
      const request = new Request("https://worker.example/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "ping",
          "x-github-delivery": crypto.randomUUID(),
          "x-hub-signature-256": await sign(secret, body),
        },
        body,
      });
      const ctx = createExecutionContext();
      return (await worker.fetch(request as never, bare(key.privateJwk), ctx)).status;
    };
    expect(await send(env.GITHUB_WEBHOOK_SECRET)).toBe(401);
    expect(await send(HOOK_SECRET)).not.toBe(401);
  });

  it("App をまだ持たない Worker は、置いてあるアカウントの名前で、公開鍵と様子（Worker の URL）を置く", async () => {
    const key = await newKey();
    const unreachable = (() => Promise.reject(new Error("呼ばない"))) as unknown as typeof fetch;
    expect(await publishToConsole(bare(key.privateJwk), unreachable, 100)).toBe("published");
    const published = await env.DB.prepare(
      "SELECT key_id FROM fire_port_keys WHERE account = 'acme'",
    ).first();
    expect(published).toEqual({ key_id: key.keyId });
    const status = await env.DB.prepare(
      "SELECT facts FROM worker_status WHERE account = 'acme'",
    ).first<{ facts: string }>();
    expect(JSON.parse(status!.facts)).toMatchObject({
      app: false,
      app_missing: null,
      url: env.WORKER_PUBLIC_URL,
    });
  });

  it("登録した App の鍵で、インストールの権限を読んで、足りない権限を様子に置く", async () => {
    const key = await newKey();
    // App の持ち主は App の ID ごとに覚えるので、ほかのテストと ID を変える
    const at = { account: "acme", appId: APP_ID + 1 };
    await store(key.publicJwk, at, at, await testAppPem());
    const github = ((input: RequestInfo | URL) =>
      Promise.resolve(
        new URL(String(input)).pathname.endsWith("/app/installations")
          ? Response.json([{ account: { login: "Acme" }, permissions: { contents: "read" } }])
          : Response.json({ owner: { login: "Acme" } }),
      )) as unknown as typeof fetch;
    const stored = await withStoredApp(bare(key.privateJwk));
    expect(await publishToConsole(stored, github, Date.now())).toBe("published");
    const status = await env.DB.prepare(
      "SELECT facts FROM worker_status WHERE account = 'acme'",
    ).first<{ facts: string }>();
    const facts = JSON.parse(status!.facts) as { app_missing: string[] | null };
    expect(facts.app_missing).toContain("issues:write");
    expect(facts.app_missing).not.toContain("contents:read");
  });
});

describe("App を作った・作り直した直後の Webhook", () => {
  /** 本体の Worker の受け口へ、その秘密の値で署名して送る */
  const deliver = async (to: Env, secret: string, event = "ping", payload: object = {}) => {
    const body = JSON.stringify(payload);
    const request = new Request("https://worker.example/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": crypto.randomUUID(),
        "x-hub-signature-256": await sign(secret, body),
      },
      body,
    });
    return worker.fetch(request as never, to, createExecutionContext());
  };
  const appReads = (prepare: { mock: { calls: unknown[][] } }): number =>
    prepare.mock.calls.filter(([sql]) => String(sql).includes("FROM github_apps")).length;

  it("App を作った直後のインストールの出来事は、行を読み直して、新しい秘密の値で確かめる（ping → 保存 → installation）", async () => {
    const key = await newKey();
    const at = { account: "acme", appId: APP_ID + 2 };
    const e = bare(key.privateJwk, { GITHUB_REPOSITORY: "" });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(Response.json({ owner: { login: "Acme" } })),
    );
    // GitHub は App の登録のときに ping を送る。行を置く前に届くと、「行が無い」を覚える
    expect((await deliver(e, HOOK_SECRET)).status).toBe(401);
    await store(key.publicJwk, at, at, await testAppPem());
    now.mockReturnValue(1_006_000);
    const installed = await deliver(e, HOOK_SECRET, "installation", {
      action: "created",
      installation: { id: 1, app_id: at.appId },
      repositories: [{ full_name: "acme/one" }],
    });
    expect(installed.status).toBe(200);
    expect(await installed.json()).toMatchObject({ added: ["acme/one"] });
    expect((await deliver(e, env.GITHUB_WEBHOOK_SECRET)).status, "環境の値では通さない").toBe(401);
  });

  it("署名の合わない要求が続いても、行を読み直すのは 5 秒に 1 回まで", async () => {
    const key = await newKey();
    const e = bare(key.privateJwk);
    const now = vi.spyOn(Date, "now").mockReturnValue(2_000_000);
    const prepare = vi.spyOn(env.DB, "prepare");
    for (let i = 0; i < 5; i++) expect((await deliver(e, "wrong")).status).toBe(401);
    expect(appReads(prepare)).toBe(1);
    now.mockReturnValue(2_004_999);
    await deliver(e, "wrong");
    expect(appReads(prepare)).toBe(1);
    now.mockReturnValue(2_005_000);
    for (let i = 0; i < 5; i++) await deliver(e, "wrong");
    expect(appReads(prepare)).toBe(2);
    // 署名の無い要求と、環境の値の App で動く Worker は、読み直さない
    const unsigned = new Request("https://worker.example/github", { method: "POST", body: "{}" });
    now.mockReturnValue(2_020_000);
    await worker.fetch(unsigned as never, e, createExecutionContext());
    await deliver(bare(key.privateJwk, { GITHUB_APP_ID: "1" }), "wrong");
    expect(appReads(prepare)).toBe(2);
  });

  it("App を作り直したら、前の App を覚えていても、新しい秘密の値で確かめる", async () => {
    const key = await newKey();
    const e = bare(key.privateJwk);
    const now = vi.spyOn(Date, "now").mockReturnValue(3_000_000);
    await store(key.publicJwk);
    expect((await deliver(e, HOOK_SECRET)).status).not.toBe(401);
    await env.DB.exec("DELETE FROM github_apps");
    const next = { account: "acme", appId: APP_ID + 3 };
    const sealed = await sealApp((await publicPortKey(key.publicJwk))!, next, {
      pem: PEM,
      webhookSecret: "test-next-webhook-secret-Q7",
    });
    await env.DB.prepare(
      `INSERT INTO github_apps (account, app_id, slug, key_id, wrapped_key, iv, ciphertext,
         client_id, client_secret_iv, client_secret_ciphertext, updated_at, updated_by)
       VALUES ('acme', ?, 'factory-acme', ?, ?, ?, ?, 'Iv1.test', '', '', 0, 'boss')`,
    )
      .bind(next.appId, sealed.keyId, sealed.wrappedKey, sealed.iv, sealed.ciphertext)
      .run();
    now.mockReturnValue(3_010_000);
    expect((await deliver(e, "test-next-webhook-secret-Q7")).status).not.toBe(401);
  });
});
