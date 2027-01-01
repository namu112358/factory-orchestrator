/**
 * D1 の大きさを毎時残す仕事（src/d1/d1-size.ts・src/index.ts の scheduled）
 */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

import worker from "../../src/index.ts";

const HOUR = 60 * 60_000;

type Row = { day: string; size: number; read_at: number };
const saved = async () =>
  (await env.DB.prepare("SELECT day, size, read_at FROM d1_sizes ORDER BY day").all<Row>()).results;
const save = (readAt: number, size: number) =>
  env.DB.prepare("INSERT INTO d1_sizes (day, size, read_at) VALUES (?, ?, ?)")
    .bind(new Date(readAt).toISOString().slice(0, 10), size, readAt)
    .run();

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await env.DB.prepare("DELETE FROM d1_sizes").run();
});

describe("毎時の仕事", () => {
  const AT = Date.UTC(2027, 0, 5, 10, 0);
  // 毎時の仕事が console.error を包むので、後から console を読んでも、この見張りは取れない
  let logged: MockInstance<typeof console.error>;
  const hourly = (given: Env = env) =>
    worker.scheduled(
      createScheduledController({ scheduledTime: new Date(), cron: "0 * * * *" }),
      given,
    );
  const reconciled = async () =>
    (await env.DB.prepare("SELECT repository FROM reconcile_runs ORDER BY repository").all())
      .results.length;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: AT });
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await env.DB.prepare(
      `INSERT INTO repositories (repository, mode, settings, updated_at)
       VALUES ('another/repo', 'shadow', '{}', 0)`,
    ).run();
  });
  afterEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM repositories"),
      env.DB.prepare("DELETE FROM reconcile_runs"),
    ]);
  });

  it("リポジトリがいくつあっても、同じ日に何度流しても、その日の 1 行を新しい値に書き直す", async () => {
    await save(AT - HOUR, 1);
    await hourly();
    vi.setSystemTime(AT + HOUR);
    await hourly();
    expect(await reconciled(), "リポジトリ 2 つを 2 回").toBe(4);
    const rows = await saved();
    expect(rows).toEqual([
      { day: "2027-01-05", size: expect.any(Number) as number, read_at: AT + HOUR },
    ]);
    expect(rows[0]?.size).toBeGreaterThan(1);
  });

  it("日が替わったら、次の行を足す", async () => {
    await hourly();
    vi.setSystemTime(AT + 14 * HOUR);
    await hourly();
    expect((await saved()).map((row) => row.day)).toEqual(["2027-01-05", "2027-01-06"]);
  });

  /** 大きさを読む文の答えか、行を書く文だけを差し替えた D1 */
  const broken = (sql: string, run: () => Promise<unknown>): Env => {
    const prepare = (text: string) => {
      const statement = env.DB.prepare(text);
      if (!text.startsWith(sql)) return statement;
      const replaced = { run, bind: () => replaced };
      return replaced as unknown as D1PreparedStatement;
    };
    const db = new Proxy(env.DB, {
      get: (target, key) => {
        if (key === "prepare") return prepare;
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? (value.bind(target) as unknown) : value;
      },
    });
    return { ...env, DB: db };
  };

  it.each([
    ["大きさが無い", "SELECT 1", () => Promise.resolve({ meta: {} })],
    ["大きさが数でない", "SELECT 1", () => Promise.resolve({ meta: { size_after: "9" } })],
    ["読めない", "SELECT 1", () => Promise.reject(new Error("D1 が落ちている"))],
    [
      "表がまだ無い・書けない",
      "INSERT INTO d1_sizes",
      () => Promise.reject(new Error("no such table: d1_sizes")),
    ],
  ])("%sときは、行を変えずに記録し、ほかの仕事を続ける", async (_, sql, run) => {
    await save(AT - HOUR, 1);
    await hourly(broken(sql, run));
    expect(await saved()).toEqual([{ day: "2027-01-05", size: 1, read_at: AT - HOUR }]);
    expect(logged).toHaveBeenCalledWith("D1 の大きさを残せませんでした", expect.any(Error));
    expect(await reconciled()).toBe(2);
  });
});
