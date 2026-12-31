/**
 * D1 に登録した起動の口（fire_ports。src/dispatch/stored-ports.ts・src/dispatch/port-crypto.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { candidatePorts, portOf } from "../../src/dispatch/core/ports.ts";
import type { PortPlace } from "../../src/dispatch/port-crypto.ts";
import { portBookOf } from "../../src/dispatch/ports.ts";
import {
  carryStoredPorts,
  publishToConsole,
  StoredPortsUnavailable,
  withStoredPorts,
} from "../../src/dispatch/stored-ports.ts";
import { testAppPem } from "./support/app-key.ts";
import {
  newKey,
  register,
  STORED_TOKEN as TOKEN,
  STORED_URL as URL_A,
} from "./support/stored-port.ts";

const REPOSITORY = "Acme/app";

const place = (over: Partial<PortPlace> = {}): PortPlace => ({
  account: "acme",
  login: "dev-a",
  repository: REPOSITORY,
  kind: "",
  slot: 0,
  ...over,
});

const scoped = (privateJwk: string | undefined, extra: Record<string, string> = {}) =>
  ({
    ...env,
    GITHUB_REPOSITORY: REPOSITORY,
    directorName: REPOSITORY,
    ...(privateJwk === undefined ? {} : { FIRE_PORTS_PRIVATE_KEY: privateJwk }),
    ...extra,
  }) as unknown as Env;

const envPorts = (url: string) => ({
  ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
    { url, token: "test-env-token", repository: REPOSITORY },
  ]),
});

afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM fire_ports");
  await env.DB.exec("DELETE FROM fire_port_keys");
  await env.DB.exec("DELETE FROM worker_status");
});

describe("D1 に登録した起動の口", () => {
  it("公開鍵で暗号にした口を、秘密鍵を持つ Worker が開けて、その人の口として使う（環境の値の口より先）", async () => {
    const key = await newKey();
    await register(key.publicJwk, place());
    await register(key.publicJwk, place({ kind: "refine" }), {
      url: "https://fire.invalid/stored-refine",
      token: TOKEN,
    });
    const book = portBookOf(
      await withStoredPorts(scoped(key.privateJwk, envPorts("https://fire.invalid/env"))),
    );
    expect(candidatePorts("Dev-A", "implement", book)).toEqual(["login:dev-a"]);
    expect(portOf("login:dev-a", book)).toEqual({ url: URL_A, token: TOKEN });
    expect(candidatePorts("dev-a", "refine", book), "種類を分けない口は後に試す").toEqual([
      "login:dev-a/refine",
      "login:dev-a",
    ]);
    expect(portOf("login:dev-a/refine", book)?.url).toBe("https://fire.invalid/stored-refine");
  });

  it("D1 の行に、URL とトークンの生の値は入らない", async () => {
    const key = await newKey();
    await register(key.publicJwk, place());
    const row = await env.DB.prepare("SELECT * FROM fire_ports").first<Record<string, unknown>>();
    const text = JSON.stringify(row);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(URL_A);
    expect(row?.["token_tail"]).toBe(TOKEN.slice(-4));
  });

  it("登録の無いアカウントの Worker は、鍵があっても無くても、今までどおり環境の値の口で動く（env をそのまま返す）", async () => {
    const key = await newKey();
    await register(key.publicJwk, place({ account: "other", repository: "other/app" }));
    for (const privateJwk of [key.privateJwk, undefined]) {
      const e = scoped(privateJwk, envPorts("https://fire.invalid/env"));
      expect(await withStoredPorts(e)).toBe(e);
      expect(portOf("login:dev-a", portBookOf(e))?.url).toBe("https://fire.invalid/env");
    }
  });

  it("登録があるのに開けない（鍵を置いていない・鍵を替えた）人は、既定の口にも環境の値の口にも移さず、起動しない", async () => {
    const [before, after] = [await newKey(), await newKey()];
    await register(before.publicJwk, place());
    for (const privateJwk of [undefined, after.privateJwk]) {
      const e = scoped(privateJwk, envPorts("https://fire.invalid/env"));
      const book = portBookOf(await withStoredPorts(e));
      expect(candidatePorts("dev-a", "implement", book)).toEqual([]);
    }
  });

  it("ほかのアカウントの行は読まない（同じ D1 を使う、よその Worker の口）", async () => {
    const [mine, theirs] = [await newKey(), await newKey()];
    await register(theirs.publicJwk, place({ account: "other", repository: "other/app" }));
    await register(mine.publicJwk, place({ account: "other", repository: "other/app", slot: 1 }));
    const e = scoped(mine.privateJwk, envPorts("https://fire.invalid/env"));
    expect(await withStoredPorts(e)).toBe(e);
  });

  it("開けない口（行を別の人・別のリポジトリに写した・暗号文が壊れた）は使わず、その人を起動しない。理由を記録に出し、トークンは出さない", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await newKey();
    // dev-b の口として暗号にした行を、dev-a の行として置く
    await register(key.publicJwk, place({ login: "dev-b" }), undefined, { login: "dev-a" });
    // 帳面の気がかりは、同じ文なら 1 回しか記録に出さない。ほかのテストと違う数にする
    await register(key.publicJwk, place({ login: "dev-b", slot: 1 }), undefined, {
      login: "dev-a",
      slot: 1,
    });
    const book = portBookOf(
      await withStoredPorts(scoped(key.privateJwk, envPorts("https://fire.invalid/env"))),
    );
    expect(candidatePorts("dev-a", "implement", book), "環境の値の口にも移らない").toEqual([]);
    const logged = error.mock.calls.flat().join("\n");
    expect(logged).toContain("開けない");
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain("dev-a");
  });

  it("元の行を開けた後でも、別の人の行に写した同じ暗号文は開かない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await newKey();
    await register(key.publicJwk, place({ login: "dev-b" }));
    const e = scoped(key.privateJwk);
    expect(portOf("login:dev-b", portBookOf(await withStoredPorts(e)))?.url, "元の行を開ける").toBe(
      URL_A,
    );
    await env.DB.prepare(
      `INSERT INTO fire_ports (account, login, repository, kind, slot, label, key_id, wrapped_key, iv, ciphertext, token_tail, updated_at, updated_by)
       SELECT account, 'dev-a', repository, kind, slot, label, key_id, wrapped_key, iv, ciphertext, token_tail, updated_at, updated_by FROM fire_ports`,
    ).run();
    const book = portBookOf(await withStoredPorts(e));
    expect(candidatePorts("dev-a", "implement", book), "写した行は使わない").toEqual([]);
    expect(portOf("login:dev-b", book)?.url).toBe(URL_A);
  });

  it("D1 が答えないときは、登録が無いのとは分ける（オーケストレーターは、前に読めた口のまま動く）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await newKey();
    await register(key.publicJwk, place());
    const e = scoped(key.privateJwk);
    const before = await withStoredPorts(e);
    const down = {
      ...e,
      DB: {
        prepare: () => {
          throw new Error("D1_ERROR: Network connection lost.");
        },
      },
    } as unknown as Env;
    await expect(withStoredPorts(down)).rejects.toBeInstanceOf(StoredPortsUnavailable);
    const kept = portBookOf(await carryStoredPorts(down, before));
    expect(portOf("login:dev-a", kept)?.url).toBe(URL_A);
    expect(await carryStoredPorts(down, null), "前に読めた口が無ければ、env のまま").toBe(down);
  });

  it("そのリポジトリの口を登録していない人は、空の並び（ほかのリポジトリの口・環境の値の口を使わない）", async () => {
    const key = await newKey();
    await register(key.publicJwk, place({ repository: "acme/other" }));
    const book = portBookOf(
      await withStoredPorts(scoped(key.privateJwk, envPorts("https://fire.invalid/env"))),
    );
    expect(candidatePorts("dev-a", "implement", book)).toEqual([]);
  });

  it("表がまだ無い D1 でも落ちず、環境の値の口で動く", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await newKey();
    const e = { ...scoped(key.privateJwk), DB: env.MIGRATION_DB } as unknown as Env;
    expect(await withStoredPorts(e)).toBe(e);
  });
});

describe("管理画面に渡す公開鍵と様子を D1 に置く", () => {
  // App の持ち主は App の ID ごとに覚えるので、テストごとに ID を変える
  let appSeq = 9000;
  const app = async (privateJwk: string | undefined) =>
    ({
      ...scoped(privateJwk),
      GITHUB_APP_ID: String(++appSeq),
      GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    }) as unknown as Env;
  /** 偽の GitHub: App の持ち主と、そのアカウントのインストール（permissions が null なら、インストールを 401 で断る） */
  const READ_ONLY: Record<string, string> = { checks: "read", contents: "read" };
  const owner = (name: string, permissions: Record<string, string> | null = READ_ONLY) =>
    ((input: RequestInfo | URL, init?: RequestInit) => {
      // 実行環境が受けない init（redirect: "error" など）は、偽の fetch でも落とす
      void new Request(input, init);
      if (!new URL(String(input)).pathname.endsWith("/app/installations")) {
        return Promise.resolve(Response.json({ owner: { login: name }, slug: "factory-acme" }));
      }
      if (permissions === null || init?.redirect !== "manual") {
        return Promise.resolve(Response.json({}, { status: 401 }));
      }
      const others = { account: { login: "elsewhere" }, permissions: { issues: "write" } };
      return Promise.resolve(Response.json([others, { account: { login: name }, permissions }]));
    }) as unknown as typeof fetch;
  const keyRow = (account: string) =>
    env.DB.prepare("SELECT key_id, public_jwk, updated_at FROM fire_port_keys WHERE account = ?")
      .bind(account)
      .first<{ key_id: string; public_jwk: string; updated_at: number }>();

  it("App の持ち主のアカウント（小文字）の行に、公開鍵だけを置く。同じ鍵なら書き直さない", async () => {
    const key = await newKey();
    const worker = await app(key.privateJwk);
    expect(await publishToConsole(worker, owner("Acme"), 100)).toBe("published");
    const row = await keyRow("acme");
    expect(row).toEqual({ key_id: key.keyId, public_jwk: key.publicJwk, updated_at: 100 });
    expect(new Set(Object.keys(JSON.parse(row!.public_jwk) as object))).toEqual(
      new Set(["e", "kty", "n"]),
    );
    expect(await publishToConsole(worker, owner("Acme"), 200)).toBe("published");
    expect((await keyRow("acme"))?.updated_at, "鍵の行は書き直さない").toBe(100);
  });

  it("鍵を替えたら、行を新しい公開鍵に書き換える（前の鍵で暗号にした口は開けなくなる）", async () => {
    const [before, after] = [await newKey(), await newKey()];
    const worker = await app(before.privateJwk);
    await publishToConsole(worker, owner("acme"), 100);
    await register(before.publicJwk, place());
    const rotated = { ...worker, FIRE_PORTS_PRIVATE_KEY: after.privateJwk } as unknown as Env;
    expect(await publishToConsole(rotated, owner("acme"), 200)).toBe("published");
    expect((await keyRow("acme"))?.key_id).toBe(after.keyId);
    const book = portBookOf(await withStoredPorts(rotated));
    expect(candidatePorts("dev-a", "implement", book), "前の鍵の口は使えない").toEqual([]);
  });

  it("鍵が無い・鍵として読めない・App の持ち主が分からないなら、公開鍵を置かない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await newKey();
    expect(await publishToConsole(await app(undefined), owner("acme"), 1)).toBe("published");
    expect(await publishToConsole(await app("{}"), owner("acme"), 1)).toBe("published");
    expect(await keyRow("acme")).toBeNull();
    const unknown = (() =>
      Promise.resolve(Response.json({}, { status: 500 }))) as unknown as typeof fetch;
    await env.DB.exec("DELETE FROM worker_status");
    expect(await publishToConsole(await app(key.privateJwk), unknown, 1)).toBe("no-account");
    expect(await keyRow("acme")).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM worker_status").first()).toEqual({
      n: 0,
    });
  });

  it("様子は、値を入れずに、置いてあるかどうかだけを毎回書く", async () => {
    const key = await newKey();
    const worker = {
      ...(await app(key.privateJwk)),
      OTLP_KEY: "test-otlp-key-not-real",
      ROUTINE_FIRE_URL: "",
      ROUTINE_FIRE_PORTS_DEV_A: "[]",
      REVIEW_CHECK: "none",
      WIP_LIMIT_PER_OWNER: "5",
    } as unknown as Env;
    await publishToConsole(worker, owner("Acme"), 100);
    await publishToConsole(worker, owner("Acme"), 200);
    const row = await env.DB.prepare(
      "SELECT facts, checked_at FROM worker_status WHERE account = 'acme'",
    ).first<{
      facts: string;
      checked_at: number;
    }>();
    expect(row?.checked_at).toBe(200);
    expect(JSON.parse(row!.facts)).toEqual({
      app: true,
      app_slug: "factory-acme",
      app_missing: ["issues:write", "pull_requests:write"],
      claim_key: true,
      otlp_key: true,
      slack_env: false,
      axiom_env: false,
      slack_users: {},
      slack_users_broken: false,
      port_key: true,
      default_port: false,
      default_ports: false,
      env_ports: true,
      limits: { WIP_LIMIT_PER_OWNER: "5" },
      fire_port_order: "first",
      tools: { REVIEW_CHECK: "none" },
      url: env.WORKER_PUBLIC_URL,
    });
    expect(row!.facts).not.toContain("test-otlp-key-not-real");
  });

  const factsOf = async () => {
    const row = await env.DB.prepare(
      "SELECT facts FROM worker_status WHERE account = 'acme'",
    ).first<{ facts: string }>();
    return JSON.parse(row?.facts ?? "{}") as Record<string, unknown>;
  };

  it("App のインストールの権限を GitHub に聞き、足りないものを様子に入れる。読めなければ null", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await newKey();
    const enough = { checks: "read", contents: "write", issues: "write", pull_requests: "write" };
    await publishToConsole(await app(key.privateJwk), owner("Acme", enough), 100);
    expect((await factsOf())["app_missing"]).toEqual([]);
    const readOnly = { ...enough, issues: "read" };
    await publishToConsole(await app(key.privateJwk), owner("Acme", readOnly), 200);
    expect((await factsOf())["app_missing"]).toEqual(["issues:write"]);
    await publishToConsole(await app(key.privateJwk), owner("Acme", null), 300);
    expect((await factsOf())["app_missing"]).toBeNull();
  });

  it("口を開ける鍵は、置いてあるだけでなく、鍵として読めるかを様子に入れる", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await publishToConsole(await app("{}"), owner("Acme"), 100);
    expect((await factsOf())["port_key"]).toBe(false);
  });

  it("Axiom は、本体の Worker が実際に送れる形の値がそろっているかを様子に入れる", async () => {
    const key = await newKey();
    const values = {
      ...(await app(key.privateJwk)),
      AXIOM_TOKEN: "from-env",
      AXIOM_DOMAIN: "axiom.invalid",
      AXIOM_DATASET_LOGS: "logs",
      AXIOM_DATASET_TRACES: "traces",
      AXIOM_DATASET_METRICS: "metrics",
    };
    await publishToConsole(values, owner("Acme"), 100);
    expect((await factsOf())["axiom_env"]).toBe(true);
    const wrong = { ...values, AXIOM_DOMAIN: "https://axiom.invalid" };
    await publishToConsole(wrong, owner("Acme"), 200);
    expect((await factsOf())["axiom_env"]).toBe(false);
  });
});
