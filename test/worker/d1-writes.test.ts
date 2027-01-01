/**
 * D1 に書く行を減らす: 消した索引・1 日の書き込みの見積もり（GET /state の d1Writes）・問い合わせ。
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import d1WritesByDay from "../../queries/d1-writes-by-day.sql?raw";
import otelEventsByName from "../../queries/otel-events-by-name.sql?raw";
import { ROWID_UNCOUNTED_TABLES, utcDayStart } from "../../src/d1/core/d1-writes.ts";
import { d1Usage, readRowids } from "../../src/d1/d1-usage.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { recordReconcile } from "../../src/reconcile/reconcile.ts";

const indexesOf = async (table: string) =>
  (
    await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name",
    )
      .bind(table)
      .all<{ name: string }>()
  ).results.map((r) => r.name);

const insertOtel = (id: string, name: string, receivedAt: number, decision: string | null = null) =>
  env.DB.prepare(
    `INSERT INTO otel_events (id, name, at, session_id, decision, attributes, attribute_keys, resource,
       resource_keys, received_at)
     VALUES (?, ?, ?, 's-271', ?, '{}', '[]', '{}', '[]', ?)`,
  )
    .bind(id, name, receivedAt, decision, receivedAt)
    .run();

const insertGithub = (id: string, receivedAt: number) =>
  env.DB.prepare("INSERT INTO github_events (delivery_id, event, received_at) VALUES (?, 'x', ?)")
    .bind(id, receivedAt)
    .run();

const okResult = { status: "ok" as const, detail: null, apiCalls: 0, issues: 0 };
const noForward = { forwarded: 0, failed: 0, skipped: 0, more: false };

describe("マイグレーション 0029", () => {
  it("Worker と Cron が流す問い合わせが使わない索引を消し、使う索引は残す", async () => {
    expect(await indexesOf("otel_events")).toEqual([
      "otel_events_session",
      "sqlite_autoindex_otel_events_1",
    ]);
    // github_events_issue は毎時の突き合わせの網（src/reconcile/reconcile.ts の readNetIssues）が repository・issue で引くので残す
    expect(await indexesOf("github_events")).toEqual([
      "github_events_issue",
      "sqlite_autoindex_github_events_1",
    ]);
    expect(await indexesOf("plan_shadow")).toEqual([
      "plan_shadow_issue_at",
      "sqlite_autoindex_plan_shadow_1",
    ]);
    expect(await indexesOf("otel_spans")).toEqual([
      "otel_spans_session",
      "sqlite_autoindex_otel_spans_1",
    ]);
    expect(await indexesOf("otel_metrics")).toEqual(["sqlite_autoindex_otel_metrics_1"]);
  });
});

describe("1 日の書き込みの見積もり（d1Usage）", () => {
  it("毎時の突き合わせが残した rowid を目印に、今日入れた行と索引の分を数え、上限に対する割合を出す", async () => {
    const now = Date.now();
    const dayStart = utcDayStart(now);
    const before = await readRowids(env.DB);
    expect(before.otel_events, "表ごとの rowid を読む").toBeTypeOf("number");
    // 0 時（UTC）の突き合わせが目印を残した
    await recordReconcile(env, dayStart, dayStart, okResult, noForward, before);

    for (let i = 0; i < 3; i++)
      await insertOtel(`e-271-${now}-${i}`, "claude_code.api_request", now);
    await insertGithub(`g-271-${now}`, now);

    const usage = await d1Usage({ ...env, D1_DAILY_WRITE_LIMIT: "100" }, now);
    expect(usage.since).toBe(dayStart);
    expect(usage.limit).toBe(100);
    const otel = usage.tables.find((t) => t.table === "otel_events");
    expect(otel, "otel_events: 3 行 ×（1 + 索引 2）").toEqual({
      table: "otel_events",
      rows: 3,
      indexes: 2,
      writes: 9,
    });
    const github = usage.tables.find((t) => t.table === "github_events");
    expect(github, "github_events: 1 行 ×（1 + 索引 2）").toEqual({
      table: "github_events",
      rows: 1,
      indexes: 2,
      writes: 3,
    });
    // 目印を書いた reconcile_runs の 1 行（主キー・時間帯の索引）も入る
    expect(usage.writes).toBe(usage.tables.reduce((s, t) => s + t.writes, 0));
    expect(usage.writes).toBeGreaterThanOrEqual(12);
    expect(usage.ratio).toBe(usage.writes / 100);
  });

  it("rowid が GitHub の ID になる表（check_results・reviews）は、大きい ID の行が入っても数えず、uncounted に出す", async () => {
    const now = Date.now();
    const dayStart = utcDayStart(now);
    await recordReconcile(env, dayStart, dayStart, okResult, noForward, await readRowids(env.DB));
    // GitHub のチェックの ID（10^10 くらい）。rowid の差で数えると、1 行で上限の何百倍にもなる
    await env.DB.prepare(
      "INSERT INTO check_results (id, name, repository) VALUES (?, 'check', 'owner/name')",
    )
      .bind(42_123_456_789 + (now % 1000))
      .run();
    await insertOtel(`big-271-${now}`, "claude_code.api_request", now);

    const usage = await d1Usage(env, now);
    expect(usage.tables.map((t) => t.table)).not.toContain("check_results");
    expect(usage.uncounted).toEqual(["check_results", "check_totaled", "reviews"]);
    expect(usage.ratio, "大きい ID の行で割合が跳ねない").toBeLessThan(0.01);
    expect(usage.tables.find((t) => t.table === "otel_events")?.rows).toBe(1);
  });

  it("全部のマイグレーションを当てたスキーマで、INTEGER PRIMARY KEY（AUTOINCREMENT なし）の表は、どれも数えない表にある", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'",
    ).all<{ name: string; sql: string }>();
    // 列の定義に INTEGER PRIMARY KEY を持ち、AUTOINCREMENT の無い表（rowid がその列の値になる）
    const aliased = results
      .filter(
        (t) => /\bINTEGER\s+PRIMARY\s+KEY\b/iu.test(t.sql) && !/\bAUTOINCREMENT\b/iu.test(t.sql),
      )
      .map((t) => t.name)
      .sort(byCodeUnit);
    expect(aliased).toEqual([...ROWID_UNCOUNTED_TABLES].sort(byCodeUnit));
  });

  it("上限の設定が無ければ 150 万行", async () => {
    const usage = await d1Usage(env, Date.now());
    expect(usage.limit).toBe(1_500_000);
  });
});

describe("毎時の突き合わせの記録（recordReconcile）", () => {
  it("目印（d1_rowids）を書く", async () => {
    const now = Date.now();
    const id = await recordReconcile(env, now, now, okResult, noForward, { runs: 3 });
    const row = await env.DB.prepare("SELECT d1_rowids FROM reconcile_runs WHERE id = ?")
      .bind(id)
      .first<{ d1_rowids: string }>();
    expect(row?.d1_rowids).toBe('{"runs":3}');
  });

  it("d1_rowids の列が無い D1（0029 を当てる前に配った間）では、その列を除いて記録を書く", async () => {
    const statements: string[] = [];
    // d1_rowids の列を含む文だけを、列が無い D1 の誤りで落とす
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key !== "prepare") return Reflect.get(target, key, target);
        return (sql: string) => {
          statements.push(sql);
          if (!sql.includes("d1_rowids")) return target.prepare(sql);
          return {
            bind: () => ({
              run: () =>
                Promise.reject(
                  new Error(
                    "D1_ERROR: table reconcile_runs has no column named d1_rowids: SQLITE_ERROR",
                  ),
                ),
            }),
          };
        };
      },
    });
    const now = Date.now();
    const id = await recordReconcile({ ...env, DB: db }, now, now, okResult, noForward, {
      runs: 3,
    });
    expect(statements).toHaveLength(2);
    const row = await env.DB.prepare("SELECT status, d1_rowids FROM reconcile_runs WHERE id = ?")
      .bind(id)
      .first();
    expect(row, "記録は残り、目印だけが無い").toEqual({ status: "ok", d1_rowids: null });
  });

  it("ほかの誤りは、そのまま落とす", async () => {
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key !== "prepare") return Reflect.get(target, key, target);
        return () => ({
          bind: () => ({
            run: () => Promise.reject(new Error("D1_ERROR: network connection lost")),
          }),
        });
      },
    });
    const now = Date.now();
    await expect(
      recordReconcile({ ...env, DB: db }, now, now, okResult, noForward, null),
    ).rejects.toThrow("network connection lost");
  });
});

describe("問い合わせ（Issue #271）", () => {
  it("d1-writes-by-day.sql: 日と表ごとに、入れた行と索引を含む書いた行を数え、日ごとの合計を付ける", async () => {
    const now = Date.now();
    await insertOtel(`q-271-${now}`, "claude_code.tool_result", now);
    const rows = (await env.DB.prepare(d1WritesByDay).all<Record<string, unknown>>()).results;
    const today = new Date(now).toISOString().slice(0, 10);
    const otel = rows.find((r) => r.day === today && r.table_name === "otel_events");
    expect(otel).toMatchObject({ indexes: 2 });
    expect(otel?.writes).toBe((otel?.rows as number) * 3);
    const total = rows.find((r) => r.day === today && r.table_name === "(total)");
    const sum = rows
      .filter((r) => r.day === today && r.table_name !== "(total)")
      .reduce((s, r) => s + (r.writes as number), 0);
    expect(total?.writes).toBe(sum);
    expect(rows[0]?.table_name, "その日の合計が先頭").toBe("(total)");
  });

  it("otel-events-by-name.sql: 日と名前ごとの行の数と、断った判定の数", async () => {
    const now = Date.now();
    await insertOtel(`n-271-${now}-1`, "claude_code.tool_decision", now, "reject");
    const rows = (await env.DB.prepare(otelEventsByName).all<Record<string, unknown>>()).results;
    const today = new Date(now).toISOString().slice(0, 10);
    const decision = rows.find((r) => r.day === today && r.name === "claude_code.tool_decision");
    expect(decision).toMatchObject({ sessions: 1 });
    expect(decision?.rejects).toBe(decision?.rows);
  });
});
