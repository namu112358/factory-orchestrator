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
  publishPortKey,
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
    expect(candidatePorts("dev-a", "refine", book)).toEqual(["login:dev-a/refine"]);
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

  it("D1 が答えないときは、登録が無いのとは分ける（指揮は、前に読めた口のまま動く）", async () => {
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

describe("公開鍵を D1 に置く", () => {
  // App の持ち主は App の ID ごとに覚えるので、テストごとに ID を変える
  let appSeq = 9000;
  const app = async (privateJwk: string | undefined) =>
    ({
      ...scoped(privateJwk),
      GITHUB_APP_ID: String(++appSeq),
      GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    }) as unknown as Env;
  const owner = (name: string) =>
    (() => Promise.resolve(Response.json({ owner: { login: name } }))) as unknown as typeof fetch;
  const keyRow = (account: string) =>
    env.DB.prepare("SELECT key_id, public_jwk, updated_at FROM fire_port_keys WHERE account = ?")
      .bind(account)
      .first<{ key_id: string; public_jwk: string; updated_at: number }>();

  it("App の持ち主のアカウント（小文字）の行に、公開鍵だけを置く。同じ鍵なら書き直さない", async () => {
    const key = await newKey();
    const worker = await app(key.privateJwk);
    expect(await publishPortKey(worker, owner("Acme"), 100)).toBe("published");
    const row = await keyRow("acme");
    expect(row).toEqual({ key_id: key.keyId, public_jwk: key.publicJwk, updated_at: 100 });
    expect(new Set(Object.keys(JSON.parse(row!.public_jwk) as object))).toEqual(
      new Set(["e", "kty", "n"]),
    );
    expect(await publishPortKey(worker, owner("Acme"), 200)).toBe("current");
    expect((await keyRow("acme"))?.updated_at).toBe(100);
  });

  it("鍵を替えたら、行を新しい公開鍵に書き換える（前の鍵で暗号にした口は開けなくなる）", async () => {
    const [before, after] = [await newKey(), await newKey()];
    const worker = await app(before.privateJwk);
    await publishPortKey(worker, owner("acme"), 100);
    await register(before.publicJwk, place());
    const rotated = { ...worker, FIRE_PORTS_PRIVATE_KEY: after.privateJwk } as unknown as Env;
    expect(await publishPortKey(rotated, owner("acme"), 200)).toBe("published");
    expect((await keyRow("acme"))?.key_id).toBe(after.keyId);
    const book = portBookOf(await withStoredPorts(rotated));
    expect(candidatePorts("dev-a", "implement", book), "前の鍵の口は使えない").toEqual([]);
  });

  it("鍵が無い・鍵として読めない・App の持ち主が分からないなら、置かない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await newKey();
    expect(await publishPortKey(await app(undefined), owner("acme"), 1)).toBe("no-key");
    expect(await publishPortKey(await app("{}"), owner("acme"), 1)).toBe("no-key");
    const unknown = (() =>
      Promise.resolve(Response.json({}, { status: 500 }))) as unknown as typeof fetch;
    expect(await publishPortKey(await app(key.privateJwk), unknown, 1)).toBe("no-account");
    expect(await keyRow("acme")).toBeNull();
  });
});
