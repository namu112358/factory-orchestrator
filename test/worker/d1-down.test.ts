/**
 * D1 に書けないとき（Issue #249。1 日の書き込みの上限に当たり、読むのは通る）も、係が出来事を受け取って動くこと。
 * 受け口・Cron・指揮の D1 の書き込みをすべて落とし（`writeFailingD1`）、Webhook → 見直し → 起動、取る・生存・終わるが通り、
 * D1 が戻ったら溜めた記録が古い順に書かれることを確かめる。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RETRY_MS } from "../../src/director.ts";
import { inboxStatement } from "../../src/forward.ts";
import { handleOtlpLogs, type OtlpEnv } from "../../src/otlp.ts";
import {
  clearRecords,
  count,
  D1_WRITE_LIMIT_ERROR,
  Factory,
  issueLabel,
  MIN,
  PLAN_COALESCE_MS,
  writeFailingD1,
} from "./support/factory.ts";
import { GO } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 受け口・Cron・指揮のどれからも D1 に書けなくする（読むのは通る） */
function d1Down(f: Factory, down: boolean): void {
  f.workerDbDown = down;
  f.directorDbDown = down;
}

/** 合図のラベル（status:ready と implement:auto）の Webhook */
async function go(f: Factory, issue: number, delivery?: string) {
  f.github.labels.set(issue, new Set(GO));
  return f.webhook(issueLabel(issue, "status:ready", f.now), delivery);
}

const eventRows = (delivery: string) =>
  count("SELECT COUNT(*) AS n FROM github_events WHERE delivery_id = ?", delivery);

/** 回の生存の時刻（指揮は、AI の番の期限をここから数える） */
const aliveAt = (f: Factory, issue: number, run: number) =>
  runInDurableObject(
    f.stub,
    (_instance, state) =>
      state.storage.sql
        .exec<{ alive_at: number | null }>(
          "SELECT alive_at FROM plan_runs WHERE issue = ? AND run = ?",
          issue,
          run,
        )
        .one().alive_at,
  );

describe("D1 に書けないとき（Issue #249）", () => {
  it("Webhook → 見直し → 起動、取る・生存（フックと OTLP）・終わるが通り、D1 が戻ったら溜めた記録が書かれる", async () => {
    const f = await Factory.create("live");
    d1Down(f, true);

    const hook = await go(f, 4901);
    expect(hook.status, "受け口は 500 を返さない").toBe(200);
    expect(hook.body, "記録は指揮の送り待ちに積んだ").toEqual({ stored: true, deferred: true });
    await f.settle();
    expect(f.fire.fired, "見直して起動した").toBe(1);
    expect(await eventRows(hook.delivery), "まだ D1 に書けていない").toBe(0);

    const claim = await f.claim(4901, 1, "session-4901");
    expect(claim, "回を取れた").toMatchObject({ claimed: true, job: "implement" });

    await f.advance(MIN);
    expect(await f.heartbeat(4901, 1, "session-4901"), "フックの生存の知らせ").toBe(200);
    expect(await aliveAt(f, 4901, 1), "生存の時刻が進んだ").toBe(f.now);
    await f.advance(MIN);
    expect(await f.toolResult("session-4901"), "OTLP の生存の知らせ").toBe(200);
    expect(await aliveAt(f, 4901, 1), "OTLP の記録からも生存の時刻が進んだ").toBe(f.now);

    expect(await f.done(4901, 1, "failed", claim.token as string), "終わる").toBe(200);

    const down = await f.stub.d1Status();
    expect(down).toMatchObject({ failing: true, lastError: expect.stringContaining("D1_ERROR") });
    expect(down.pending, "送り待ちが溜まっている").toBeGreaterThan(0);
    expect(await count("SELECT COUNT(*) AS n FROM session_signals")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM routine_claims")).toBe(0);

    d1Down(f, false);
    await f.advance(RETRY_MS);
    expect(await eventRows(hook.delivery), "Webhook の記録が書かれた").toBe(1);
    expect(
      await count("SELECT COUNT(*) AS n FROM session_signals WHERE session_id = ?", "session-4901"),
      "フックの知らせの記録が書かれた",
    ).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM routine_claims"), "取った記録").toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM routine_dones"), "終わった記録").toBe(1);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM director_actions WHERE issue = 4901 AND type = 'fire'",
      ),
      "起動の記録は 1 回だけ",
    ).toBe(1);
    expect(await f.stub.d1Status()).toMatchObject({
      failing: false,
      pending: 0,
      undispatched: 0,
    });
    expect(f.fire.fired, "書き直しで起動し直さない").toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM director_inbox"), "受け箱は使わない").toBe(0);
  });

  it("同じ Webhook が 2 回届いても、1 回しか扱わない（記録も 1 行）", async () => {
    const f = await Factory.create("live");
    d1Down(f, true);
    const first = await go(f, 4902);
    await f.settle();
    const plan = await f.planOf(4902);
    const second = await go(f, 4902, first.delivery);

    expect(second.status).toBe(200);
    expect(second.body, "指揮が重複として捨てた").toEqual({ stored: false, duplicate: true });
    await f.settle();
    expect(f.fire.fired, "起動は 1 回").toBe(1);
    expect(await f.planOf(4902), "見直し直さない").toEqual(plan);

    d1Down(f, false);
    await f.advance(RETRY_MS);
    expect(await eventRows(first.delivery), "2 回積んでも 1 行").toBe(1);
  });

  it("アラームで D1 に書けなくても、次のアラームを近い見直しの時刻に掛ける（RETRY_MS まで延ばさない）", async () => {
    const f = await Factory.create("live");
    d1Down(f, true);
    const t = f.now;
    await go(f, 4903);
    await f.advanceTo(t + PLAN_COALESCE_MS / 2);
    await go(f, 4904);
    // 1 つめの見直しのアラームを鳴らす。D1 に書けないが、2 つめの見直しは RETRY_MS より前に来る
    expect(await f.advanceTo(t + PLAN_COALESCE_MS)).toBe(1);
    const alarm = await f.alarmAt();
    expect(alarm, "2 つめの見直しの時刻").toBe(t + PLAN_COALESCE_MS / 2 + PLAN_COALESCE_MS);
    await f.settle();
    expect(f.fire.fired, "どちらも起動した").toBe(2);
    expect((await f.stub.d1Status()).failing).toBe(true);
  });

  it("移る前に D1 の受け箱に残った出来事は、D1 に書けない間も、毎時の Cron が指揮へ渡す。突き合わせも止まらない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(4905, new Set(GO));
    const old = { type: "ready", at: f.now } as const;
    await inboxStatement(
      f.workerEnv(),
      "before-move-4905",
      { issue: 4905, event: old },
      f.now,
    ).run();

    d1Down(f, true);
    const result = await f.cron();
    expect(result.status, "突き合わせは済んだ").toBe("ok");
    expect(
      f.received.map((d) => d.deliveryId),
      "受け箱の出来事を渡した",
    ).toContain("before-move-4905");
    await f.settle();
    expect(f.fire.fired, "渡した合図で起動した").toBe(1);

    d1Down(f, false);
    await f.cron();
    const row = await env.DB.prepare(
      "SELECT forwarded_at FROM director_inbox WHERE delivery_id = 'before-move-4905'",
    ).first<{ forwarded_at: number | null }>();
    expect(row?.forwarded_at, "D1 が戻ったら渡せた印を付ける").not.toBeNull();
    await f.settle();
    expect(f.fire.fired, "渡し直しても 2 回は起動しない").toBe(1);
  });

  it("OTLP の記録は、D1 に書けなければ落とし、落とした数を partialSuccess で返す", async () => {
    const otlpEnv: OtlpEnv = { ...env, DB: writeFailingD1(env.DB), OTLP_KEY: "test-otlp-key" };
    const str = (key: string, v: string) => ({ key, value: { stringValue: v } });
    const record = (sequence: number) => ({
      timeUnixNano: `${Date.now()}000000`,
      body: { stringValue: "claude_code.user_prompt" },
      attributes: [
        str("event.name", "user_prompt"),
        str("session.id", "session-otlp-4906"),
        { key: "event.sequence", value: { intValue: String(sequence) } },
      ],
    });
    const response = await handleOtlpLogs(
      new Request("https://worker.example/otlp/v1/logs", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test-otlp-key" },
        body: JSON.stringify({
          resourceLogs: [{ scopeLogs: [{ logRecords: [record(1), record(2)] }] }],
        }),
      }),
      otlpEnv,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      partialSuccess: {
        rejectedLogRecords: 2,
        errorMessage: "D1 に書けないので、記録を落としました",
      },
    });
    expect(D1_WRITE_LIMIT_ERROR).toContain("D1_ERROR");
  });
});
