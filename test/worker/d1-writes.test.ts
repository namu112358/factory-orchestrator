/**
 * D1 に書く行を減らす（Issue #271）: 消した索引・1 日の書き込みの見積もり（GET /state の d1Writes）・問い合わせ。
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import d1WritesByDay from "../../queries/d1-writes-by-day.sql?raw";
import otelEventsByName from "../../queries/otel-events-by-name.sql?raw";
import { utcDayStart } from "../../src/core/d1-writes.ts";
import { d1Usage, readRowids } from "../../src/d1-usage.ts";
import { recordReconcile } from "../../src/reconcile.ts";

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
  it("どの問い合わせも使わない索引を消し、使う索引は残す", async () => {
    expect(await indexesOf("otel_events")).toEqual([
      "otel_events_session",
      "sqlite_autoindex_otel_events_1",
    ]);
    expect(await indexesOf("github_events")).toEqual(["sqlite_autoindex_github_events_1"]);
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
    expect(github, "github_events: 1 行 ×（1 + 索引 1）").toEqual({
      table: "github_events",
      rows: 1,
      indexes: 1,
      writes: 2,
    });
    // 目印を書いた reconcile_runs の 1 行（主キー・時間帯の索引）も入る
    expect(usage.writes).toBe(usage.tables.reduce((s, t) => s + t.writes, 0));
    expect(usage.writes).toBeGreaterThanOrEqual(11);
    expect(usage.ratio).toBe(usage.writes / 100);
  });

  it("上限の設定が無ければ 10 万行", async () => {
    const usage = await d1Usage(env, Date.now());
    expect(usage.limit).toBe(100_000);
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
