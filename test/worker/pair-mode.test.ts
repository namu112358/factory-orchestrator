/**
 * 2 体で実装するモードを、管理画面で入・切する（src/console/pair-mode-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { readPairMode } from "../../src/repository/pair-mode.ts";
import {
  call,
  type Call,
  cleanConsole,
  consoleEnv,
  NOW,
  prepareConsole,
  seed,
  signIn,
} from "./support/console.ts";

const PATH = "/api/pair-mode";
const TABLE = "pair_mode_changes";

const put = (who: Call, mode: string, shown: string) =>
  call(PATH, { ...who, method: "PUT", body: { mode, shown } });
const shownTo = async (who: Call) => (await call(PATH, who)).json();
const add = (mode: string, by = "other") =>
  env.DB.prepare(`INSERT INTO ${TABLE} (mode, changed_by, changed_at) VALUES (?, ?, 1)`)
    .bind(mode, by)
    .run();
const changes = async () =>
  (await env.DB.prepare(`SELECT mode, changed_by, changed_at FROM ${TABLE} ORDER BY id`).all())
    .results;

/** 今の値を読んだ直後に、ほかの人が mode にした D1 */
const overtakenOnce = (mode: string): D1Database =>
  ({
    prepare: (sql: string) => {
      const statement = env.DB.prepare(sql);
      if (!sql.startsWith("SELECT mode")) return statement;
      return {
        first: async () => {
          const row = await statement.first();
          await add(mode);
          return row;
        },
      };
    },
  }) as unknown as D1Database;

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await env.DB.exec(`DELETE FROM ${TABLE}`);
});

describe("2 体で実装するモードを入・切する", () => {
  it("入にすると /claim の読む値も入になり、切に戻すと切になる。変えた人と時刻も残る", async () => {
    const boss = await signIn("code-admin");
    expect(await shownTo(boss)).toEqual({
      mode: "off",
      admin: true,
      changed_by: null,
      changed_at: null,
    });
    expect(await (await put(boss, "on", "off")).json()).toEqual({ changed: true, mode: "on" });
    expect(await readPairMode(env)).toBe(true);
    const by = { changed_by: "boss", changed_at: NOW };
    expect(await shownTo(boss)).toEqual({ mode: "on", admin: true, ...by });

    expect(await (await put(boss, "off", "on")).json()).toEqual({ changed: true, mode: "off" });
    expect(await readPairMode(env)).toBe(false);
    expect(await changes()).toEqual([
      { mode: "on", ...by },
      { mode: "off", ...by },
    ]);
  });

  it("同じ値の送り直しは、断らず、記録も増やさない", async () => {
    const boss = await signIn("code-admin");
    await put(boss, "on", "off");
    const again = await put(boss, "on", "off");
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ changed: false, mode: "on" });
    expect(await changes()).toHaveLength(1);
  });

  it("切には、画面の値が古くても戻せる", async () => {
    await add("on");
    const boss = await signIn("code-admin");
    expect(await (await put(boss, "off", "off")).json()).toEqual({ changed: true, mode: "off" });
    expect(await readPairMode(env)).toBe(false);
  });

  it("読んだ直後に、ほかの人が同じ値にしていたら、記録を重ねない", async () => {
    const boss = await signIn("code-admin");
    for (const [mode, shown] of [
      ["on", "off"],
      ["off", "on"],
    ] as const) {
      const before = (await changes()).length;
      const overtaken = { ...boss, env: consoleEnv({ DB: overtakenOnce(mode) }) };
      const answer = await put(overtaken, mode, shown);
      expect(await answer.json(), mode).toEqual({ changed: false, mode });
      expect((await changes()).slice(before), mode).toEqual([
        { mode, changed_by: "other", changed_at: 1 },
      ]);
    }
  });

  it("知らない値の行は切と出し、入れ直せる", async () => {
    await add("auto");
    const boss = await signIn("code-admin");
    expect(await shownTo(boss)).toMatchObject({ mode: "off" });
    expect(await (await put(boss, "on", "off")).json()).toEqual({ changed: true, mode: "on" });
  });
});

describe("2 体で実装するモードの API が断るとき", () => {
  it("CONSOLE_ADMINS でない人は、リポジトリの Admin でも変えられず、値だけが見える", async () => {
    await add("on");
    for (const code of ["code-lead", "code-a", "code-outsider"]) {
      const who = await signIn(code);
      expect((await put(who, "off", "on")).status, code).toBe(403);
      expect(await shownTo(who), code).toEqual({
        mode: "on",
        admin: false,
        changed_by: null,
        changed_at: null,
      });
    }
    expect(await changes()).toHaveLength(1);
  });

  it("古い画面から入れる・知らない値・画面の外からの PUT・ほかのメソッドは断り、記録も残さない", async () => {
    const boss = await signIn("code-admin");
    expect((await put(boss, "on", "on")).status, "古い画面").toBe(409);
    expect((await put(boss, "auto", "off")).status, "知らない値").toBe(400);
    const body = { mode: "on", shown: "off" };
    const bare = await call(PATH, { ...boss, method: "PUT", body, headers: {} });
    expect(bare.status, "ヘッダが無い").toBe(403);
    const headers = { "x-factory-console": "1", origin: "https://evil.example" };
    const foreign = await call(PATH, { ...boss, method: "PUT", body, headers });
    expect(foreign.status, "ほかのサイト").toBe(403);
    expect((await call(PATH, { ...boss, method: "POST", body })).status).toBe(405);
    expect((await call(PATH)).status, "ログインしていない").toBe(401);
    expect(await changes()).toEqual([]);
  });

  it("表がまだ無い D1 では、切と答えずに 503 で断り、ほかの設定は変えられる", async () => {
    const boss = await signIn("code-admin");
    await env.DB.exec(`ALTER TABLE ${TABLE} RENAME TO ${TABLE}_later`);
    try {
      expect((await call(PATH, boss)).status).toBe(503);
      expect((await put(boss, "on", "off")).status).toBe(503);
      const body = { repository: "acme/app", mode: "observe", shown: "off" };
      const other = await call("/api/accounts/acme/local-ci", { ...boss, method: "PUT", body });
      expect(other.status).toBe(200);
    } finally {
      await env.DB.exec(`ALTER TABLE ${TABLE}_later RENAME TO ${TABLE}`);
      await env.DB.exec("DELETE FROM local_ci_mode_changes");
    }
  });
});
