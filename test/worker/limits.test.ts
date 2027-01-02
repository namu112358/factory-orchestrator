/**
 * 同時に進める Issue の数の変更（src/console/limits-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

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

const LIMITS = "/api/accounts/acme/limits";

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
const changes = async () =>
  (
    await env.DB.prepare(
      "SELECT repository, kind, from_limit, to_limit, changed_by, changed_at FROM limit_changes ORDER BY id",
    ).all()
  ).results;
const shown = async (who: Call) => (await call(LIMITS, who)).json();
const limits = (implement: number | null, scope: number | null, priority: number | null) => ({
  implement,
  "refine-scope": scope,
  "refine-priority": priority,
});

type Listed = { repositories?: { limits: Record<string, number | null> }[] };
/** 画面と同じく、今出ている数を添えて送る */
async function put(who: Call, limit: unknown, kind = "implement", over: object = {}) {
  const now = (await shown(who)) as Listed;
  const seen = now.repositories?.[0]?.limits[kind] ?? null;
  const body = { repository: "acme/app", kind, limit, shown: seen, ...over };
  return call(LIMITS, { ...who, method: "PUT", body });
}

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await env.DB.exec("DELETE FROM limit_changes");
});

describe("同時に進める数の変更", () => {
  it("変えるまでは本体の Worker の値を出し、変えるとほかの設定を残して台帳が勝ち、だれがいつ変えたかを残す", async () => {
    await settle('{"BASE_BRANCH":"develop"}');
    await facts({ limits: { WIP_LIMIT_PER_OWNER: "4", WIP_LIMIT_TOTAL: "9" } });
    const boss = await signIn("code-admin");
    expect(await shown(boss)).toEqual({
      total: 9,
      total_known: true,
      repositories: [
        {
          repository: REPOSITORY,
          admin: true,
          limits: limits(4, 2, 1),
          changed_by: null,
          changed_at: null,
        },
      ],
    });

    expect(await (await put(boss, 6)).json()).toEqual({ changed: true, limit: 6 });
    expect(await (await put(boss, 6)).json(), "同じ値").toEqual({ changed: false, limit: 6 });
    expect((await put(boss, 2)).status).toBe(200);
    expect((await put(boss, 3, "refine-scope")).status).toBe(200);
    expect((await put(boss, 2, "refine-priority")).status).toBe(200);
    expect(await scopeFor({ ...env, WIP_LIMIT_PER_OWNER: "4" }, REPOSITORY)).toMatchObject({
      BASE_BRANCH: "develop",
      WIP_LIMIT_PER_OWNER: "2",
      WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "3",
      WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "2",
    });

    const by = { repository: REPOSITORY, changed_by: "boss", changed_at: NOW };
    expect(await changes()).toEqual([
      { ...by, kind: "implement", from_limit: null, to_limit: 6 },
      { ...by, kind: "implement", from_limit: 6, to_limit: 2 },
      { ...by, kind: "refine-scope", from_limit: null, to_limit: 3 },
      { ...by, kind: "refine-priority", from_limit: null, to_limit: 2 },
    ]);
    expect(await shown(boss)).toMatchObject({
      repositories: [{ limits: limits(2, 3, 2), changed_by: "boss", changed_at: NOW }],
    });
  });

  it("本体の Worker がまだ値を伝えていなければ、変えていない数は、分からないと答える", async () => {
    await settle('{"WIP_LIMIT_PER_OWNER":"5"}');
    await facts({ app: true });
    expect(await shown(await signIn("code-admin"))).toMatchObject({
      total: null,
      total_known: false,
      repositories: [{ limits: limits(5, null, null) }],
    });
    await facts({ limits: {} });
    expect(await shown(await signIn("code-admin")), "伝わっていて、上限が無い").toMatchObject({
      total: null,
      total_known: true,
    });
  });

  it("管理しない人は見るだけ。0・上限より多い数・整数でない数・知らない仕事・見られないリポジトリは断る", async () => {
    const member = await signIn("code-a");
    expect((await put(member, 2)).status).toBe(403);
    expect(await shown(member)).toMatchObject({
      repositories: [{ repository: REPOSITORY, admin: false }],
    });
    expect((await call(LIMITS, await signIn("code-outsider"))).status).toBe(403);
    const boss = await signIn("code-admin");
    for (const limit of [0, -1, 11, 1.5, "3", null]) {
      const refused = await put(boss, limit);
      expect(refused.status, String(limit)).toBe(400);
      expect(await refused.json()).toEqual({ error: "数の形が合いません（1 から 10 の整数）" });
    }
    expect((await put(boss, 2, "refine")).status, "知らない仕事").toBe(400);
    expect(
      (await put(boss, 2, "implement", { repository: "acme/unknown" })).status,
      "台帳に無い",
    ).toBe(400);
    expect(await settings()).toBe("{}");
    expect(await changes()).toEqual([]);
  });

  it("設定が壊れている・読んでから書くまでに変わったときは、書かずに 409 を返す", async () => {
    const boss = await signIn("code-admin");
    await settle("[]");
    expect((await put(boss, 2)).status).toBe(409);
    expect(await settings()).toBe("[]");

    await settle("{}");
    const raced = {
      prepare: (query: string) => env.DB.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        await settle('{"BASE_BRANCH":"next"}');
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    expect((await put({ ...boss, env: consoleEnv({ DB: raced }) }, 2)).status).toBe(409);
    expect(await settings()).toBe('{"BASE_BRANCH":"next"}');
    expect(await changes()).toEqual([]);
  });

  it("画面に出ていた数が今の数と違えば、増えることを確かめていないので、書かずに 409 を返す", async () => {
    await settle('{"WIP_LIMIT_PER_OWNER":"3"}');
    const boss = await signIn("code-admin");
    expect((await put(boss, 5, "implement", { shown: 8 })).status).toBe(409);
    expect((await put(boss, 5, "implement", { shown: undefined })).status).toBe(400);
    expect(await settings()).toBe('{"WIP_LIMIT_PER_OWNER":"3"}');
    expect(await changes()).toEqual([]);
  });

  it("表がまだ無い D1 では、理由を出して閉じ、設定も変えない", async () => {
    const boss = await signIn("code-admin");
    await env.DB.exec("ALTER TABLE limit_changes RENAME TO limit_changes_later");
    try {
      expect((await call(LIMITS, boss)).status).toBe(503);
      expect((await put(boss, 2)).status).toBe(503);
      expect(await settings()).toBe("{}");
    } finally {
      await env.DB.exec("ALTER TABLE limit_changes_later RENAME TO limit_changes");
    }
  });
});
