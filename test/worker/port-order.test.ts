/**
 * 起動用 API の使い方の変更（src/console/port-order-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { firePortOrderOf } from "../../src/dispatch/ports.ts";
import { scopeFor } from "../../src/repository/scope.ts";
import {
  call,
  type Call,
  cleanConsole,
  consoleEnv,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";

const PORT_ORDER = "/api/accounts/acme/port-order";

const settle = (settings: string) =>
  env.DB.prepare("UPDATE repositories SET settings = ? WHERE repository = ?")
    .bind(settings, REPOSITORY)
    .run();
const settings = async () =>
  (
    await env.DB.prepare("SELECT settings FROM repositories WHERE repository = ?")
      .bind(REPOSITORY)
      .first<{ settings: string }>()
  )?.settings;
const facts = (value: object) =>
  env.DB.prepare(
    "INSERT OR REPLACE INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
  )
    .bind(JSON.stringify(value), NOW)
    .run();
const shown = async (who: Call) => (await call(PORT_ORDER, who)).json();
const put = (who: Call, order: unknown, seen: unknown, repository = "acme/app") =>
  call(PORT_ORDER, { ...who, method: "PUT", body: { repository, order, shown: seen } });
/** 本体の Worker が、そのリポジトリの起動で使う選び方 */
const used = async (vars: object = {}) =>
  firePortOrderOf((await scopeFor({ ...env, ...vars }, REPOSITORY)) ?? {});

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(cleanConsole);

describe("起動用 API の使い方の変更", () => {
  it("何も選んでいなければ first と答え、替えると、ほかの設定を残して本体の Worker の選び方が変わる", async () => {
    await settle('{"BASE_BRANCH":"develop"}');
    await facts({ fire_port_order: "first" });
    const boss = await signIn("code-admin");
    expect(await shown(boss)).toEqual({
      order: "first",
      repositories: [{ repository: REPOSITORY, admin: true, order: "first" }],
    });
    expect(await used()).toBe("first");

    expect(await (await put(boss, "rotate", "first")).json()).toEqual({
      changed: true,
      order: "rotate",
    });
    expect(await used()).toBe("rotate");
    expect(JSON.parse((await settings()) ?? "")).toEqual({
      BASE_BRANCH: "develop",
      FIRE_PORT_ORDER: "rotate",
    });
    expect(await shown(boss)).toMatchObject({ repositories: [{ order: "rotate" }] });
    expect(await (await put(boss, "rotate", "first")).json(), "送り直し").toEqual({
      changed: false,
      order: "rotate",
    });
    expect((await put(boss, "first", "rotate")).status).toBe(200);
    expect(await used()).toBe("first");
  });

  it("環境の値が most-room なら今の値として答え、台帳で選んだ値が環境の値に勝つ", async () => {
    await facts({ fire_port_order: "most-room" });
    const boss = await signIn("code-admin");
    expect(await shown(boss)).toMatchObject({
      order: "most-room",
      repositories: [{ order: "most-room" }],
    });
    expect(await used({ FIRE_PORT_ORDER: "most-room" })).toBe("most-room");
    expect((await put(boss, "first", "most-room")).status).toBe(200);
    expect(await used({ FIRE_PORT_ORDER: "most-room" })).toBe("first");
  });

  it("環境の値と同じ使い方を選んでも保存し、後で環境の値が変わっても、選んだ使い方のまま", async () => {
    await facts({ fire_port_order: "rotate" });
    const boss = await signIn("code-admin");
    expect((await put(boss, "rotate", "first")).status, "画面の値が古い").toBe(409);
    expect(await (await put(boss, "rotate", "rotate")).json()).toEqual({
      changed: true,
      order: "rotate",
    });
    expect(JSON.parse((await settings()) ?? "")).toEqual({ FIRE_PORT_ORDER: "rotate" });
    expect(await used({ FIRE_PORT_ORDER: "first" })).toBe("rotate");
  });

  it("本体の Worker がまだ値を伝えていなければ null と答え、そのままでも選べる", async () => {
    await facts({ app: true });
    const boss = await signIn("code-admin");
    expect(await shown(boss)).toMatchObject({ order: null, repositories: [{ order: null }] });
    expect((await put(boss, "first", null)).status).toBe(200);
    expect(JSON.parse((await settings()) ?? "")).toEqual({ FIRE_PORT_ORDER: "first" });
  });

  it("管理しない人は見るだけ。選べない値と、台帳に無いリポジトリは断る", async () => {
    await facts({ fire_port_order: "first" });
    const member = await signIn("code-a");
    expect(await shown(member)).toMatchObject({ repositories: [{ admin: false, order: "first" }] });
    expect((await put(member, "rotate", "first")).status).toBe(403);
    expect((await call(PORT_ORDER, await signIn("code-outsider"))).status).toBe(403);
    const boss = await signIn("code-admin");
    for (const order of ["most-room", "random", null]) {
      expect((await put(boss, order, "first")).status, String(order)).toBe(400);
    }
    expect((await put(boss, "rotate", "first", "acme/unknown")).status).toBe(400);
    expect(await settings()).toBe("{}");
  });

  it("画面の値が古い・設定が壊れている・書くまでに変わったときは、書かずに 409 を返す", async () => {
    await facts({ fire_port_order: "most-room" });
    const boss = await signIn("code-admin");
    expect((await put(boss, "rotate", "first")).status, "画面の値が古い").toBe(409);
    expect(await settings()).toBe("{}");

    await settle("[]");
    expect((await put(boss, "rotate", "most-room")).status).toBe(409);
    expect(await settings()).toBe("[]");

    await settle("{}");
    const raced = {
      prepare: (query: string) => env.DB.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        await settle('{"BASE_BRANCH":"next"}');
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    const racing = { ...boss, env: consoleEnv({ DB: raced }) };
    expect((await put(racing, "rotate", "most-room")).status).toBe(409);
    expect(await settings()).toBe('{"BASE_BRANCH":"next"}');
  });
});
