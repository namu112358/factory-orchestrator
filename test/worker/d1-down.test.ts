/**
 * D1 に書けないとき（1 日の書き込みの上限に当たり、読むのは通る）も、オーケストレーターが出来事を受け取って動くこと。
 * 受け口・Cron・オーケストレーターの D1 の書き込みをすべて落とし（`writeFailingD1`）、Webhook → 見直し → 起動、取る・生存・終わるが通り、
 * D1 が戻ったら溜めた記録が古い順に書かれることを確かめる。
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HOUR_MS, nextHourAt } from "../../src/d1/core/d1-pace.ts";
import { D1_DEAD_AFTER } from "../../src/d1/core/retry.ts";
import { DRAIN_MS, RETRY_MS } from "../../src/director/director.ts";
import { FLUSH_MAX_BATCHES } from "../../src/director/outbox.ts";
import { inboxStatement } from "../../src/ingest/forward.ts";
import { handleOtlpLogs, type OtlpEnv } from "../../src/telemetry/otlp.ts";
import {
  D1_WRITE_LIMIT_ERROR,
  Factory,
  PLAN_COALESCE_MS,
  writeFailingD1,
} from "./support/factory.ts";
import { issueLabel, MIN } from "./support/inputs.ts";
import { GO } from "./support/plan-flow.ts";
import { clearRecords, count } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 受け口・Cron・オーケストレーターのどれからも D1 に書けなくする（読むのは通る） */
function d1Down(f: Factory, down: boolean): void {
  f.workerDbDown = down;
  f.directorDbDown = down;
}

/** 合図のラベル（next:implement）の Webhook */
function go(f: Factory, issue: number, delivery?: string) {
  f.github.labels.set(issue, new Set(GO));
  return f.webhook(issueLabel(issue, "next:implement", f.now), delivery);
}

const eventRows = (delivery: string) =>
  count("SELECT COUNT(*) AS n FROM github_events WHERE delivery_id = ?", delivery);

/** 回の生存の時刻（オーケストレーターは、AI の番の期限をここから数える） */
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
    expect(hook.body, "記録はオーケストレーターの送り待ちに積んだ").toEqual({
      stored: true,
      deferred: true,
    });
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
    expect(down).toMatchObject({ failing: true, error: expect.stringContaining("D1_ERROR") });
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
      error: null,
      pending: 0,
      undispatched: 0,
      dead: 0,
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
    expect(second.body, "オーケストレーターが重複として捨てた").toEqual({
      stored: false,
      duplicate: true,
    });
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

  it("移る前に D1 の受け箱に残った出来事は、D1 に書けない間も、毎時の Cron がオーケストレーターへ渡す。突き合わせも止まらない", async () => {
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

describe("D1 にもオーケストレーターの送り待ちにも書けないとき", () => {
  it("受け口は 500 を返し、その後の頼みを積まない", async () => {
    const f = await Factory.create("live");
    const labeled = issueLabel(4907, "type:feat", f.now);
    const opened = { ...labeled, payload: { ...labeled.payload, action: "opened" } };
    d1Down(f, true);
    f.directorDown = true;
    const failed = await f.webhook(opened);

    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: "記録を残せませんでした" });
    expect(f.labelRequests, "ラベル付けを頼まない").toEqual([]);

    // 送り待ちに積めれば、同じ出来事で頼みまで進む
    f.directorDown = false;
    const kept = await f.webhook(opened, failed.delivery);
    expect(kept.status).toBe(200);
    expect(kept.body).toEqual({ stored: true, deferred: true });
    expect(f.labelRequests).toEqual([{ kind: "issue-label", issue: 4907 }]);
  });

  it("生存の知らせも 500 を返し、送り待ちに積めれば 200 に戻る", async () => {
    const f = await Factory.create("live");
    d1Down(f, true);
    f.directorDown = true;
    expect(await f.sendAlive(4908, 1, "session-4908")).toEqual({
      status: 500,
      body: { error: "記録を残せませんでした" },
    });

    f.directorDown = false;
    expect(await f.sendAlive(4908, 1, "session-4908")).toEqual({
      status: 200,
      body: { stored: true },
    });
  });
});

type Sql = { exec: (...args: unknown[]) => { rowsRead: number }; original?: Sql["exec"] };

/** fn の間に、オーケストレーターが SQLite から読んだ行の数（cursor.rowsRead の和） */
async function rowsReadDuring(f: Factory, fn: () => Promise<unknown>): Promise<number> {
  const cursors: { rowsRead: number }[] = [];
  await runInDurableObject(f.stub, (_instance, state) => {
    const sql = state.storage.sql as unknown as Sql;
    const original = sql.exec.bind(sql);
    sql.original = original;
    sql.exec = (...args) => {
      const cursor = original(...args);
      cursors.push(cursor);
      return cursor;
    };
  });
  try {
    await fn();
  } finally {
    await runInDurableObject(f.stub, (_instance, state) => {
      const sql = state.storage.sql as unknown as Sql;
      if (sql.original) sql.exec = sql.original;
    });
  }
  return cursors.reduce((n, c) => n + c.rowsRead, 0);
}

/** 送り待ちに、D1 に書く記録（session_signals の 1 行）を n 個、そのまま積む（送ったか決めた印は付けておく） */
const fillOutbox = (f: Factory, n: number, prefix: string) =>
  runInDurableObject(f.stub, (_instance, state) => {
    for (let i = 0; i < n; i++) {
      const record = {
        kind: "d1",
        at: 0,
        statements: [
          {
            sql: `INSERT INTO session_signals (kind, session_id, hook, at, received_at, repository)
                  VALUES ('alive', ?, 'PostToolUse', 1, 1, 'test')`,
            params: [`${prefix}-${i}`],
          },
        ],
      };
      state.storage.sql.exec(
        "INSERT INTO outbox (record, dispatched) VALUES (?, 0)",
        JSON.stringify(record),
      );
    }
  });

const signalsLike = (prefix: string) =>
  count("SELECT COUNT(*) AS n FROM session_signals WHERE session_id LIKE ?", `${prefix}-%`);

/** 掛かっているアラームを 1 つだけ鳴らす（時計をその時刻にする） */
async function ringOnce(f: Factory): Promise<void> {
  const at = await f.alarmAt();
  if (at === null) throw new Error("アラームが掛かっていません");
  vi.setSystemTime(Math.max(at, Date.now()));
  await runDurableObjectAlarm(f.stub);
}

describe("送り待ちが溜まったとき（Issue #249）", () => {
  it("Webhook 1 つ・アラーム 1 回でオーケストレーターが読む行の数は、送り待ちの数に比例しない", async () => {
    const f = await Factory.create("live");
    d1Down(f, true);
    await fillOutbox(f, 20, "few");
    const few = await rowsReadDuring(f, () => go(f, 4911));
    await fillOutbox(f, 3000, "many");
    const many = await rowsReadDuring(f, () => go(f, 4912));
    expect(few, "読んだ行を数えられている").toBeGreaterThan(0);
    expect(many - few, `送り待ち 20 行: ${few} 行・3,020 行: ${many} 行`).toBeLessThan(100);

    const alarm = await rowsReadDuring(f, () => ringOnce(f));
    expect(alarm, "アラームも送り待ちを全部は読まない").toBeLessThan(500);
    expect((await f.stub.d1Status()).pending, "数は聞かれたときに数える").toBeGreaterThan(3000);
  });

  it("D1 が戻ったら、1 回のアラームで書くのは上限まで。残りは続くアラームで、古い順に書く", async () => {
    const f = await Factory.create("live");
    d1Down(f, true);
    const total = FLUSH_MAX_BATCHES * 50 + 120;
    await fillOutbox(f, total, "drain");
    await go(f, 4913);

    d1Down(f, false);
    await ringOnce(f);
    expect(await signalsLike("drain"), "上限の batch の分だけ書いた").toBe(FLUSH_MAX_BATCHES * 50);
    // D1 が戻った後の読み直しで積んだ見直しが今すぐなので、アラームは DRAIN_MS 後より早いこともある
    expect(await f.alarmAt(), "続きはすぐ書く").toBeLessThanOrEqual(f.now + DRAIN_MS);
    await ringOnce(f);
    expect(await signalsLike("drain"), "残りも書いた").toBe(total);
    expect((await f.stub.d1Status()).pending).toBe(0);
  });

  it("何度書いても落ちる記録が先頭にあれば、決まった回数の後に別の表へ移し、後ろの記録を書く", async () => {
    const f = await Factory.create("live");
    await f.stub.defer([{ sql: "INSERT INTO no_such_table (x) VALUES (1)", params: [] }]);
    await fillOutbox(f, 3, "behind");
    for (let i = 1; i < D1_DEAD_AFTER; i++) {
      await ringOnce(f);
      expect(await signalsLike("behind"), `${i} 回めはまだ移さない`).toBe(0);
    }
    await ringOnce(f);
    expect(await signalsLike("behind"), "移した後で、後ろの記録を書いた").toBe(3);
    expect(await f.stub.d1Status()).toMatchObject({ pending: 0, dead: 1, failing: false });
  });

  it("出来事のたびの書き込みでは、落ちた回数を数えない（アラームのときだけ数える）", async () => {
    const f = await Factory.create("live");
    await f.stub.defer([{ sql: "INSERT INTO no_such_table (x) VALUES (1)", params: [] }]);
    await fillOutbox(f, 1, "tail");
    // 出来事が多くても（受けるたびに D1 に書きに行き、落ちる）、先頭の記録は移さない
    for (let i = 0; i < D1_DEAD_AFTER * 2; i++) {
      expect(await f.heartbeat(null, null, `busy-session-${i}`)).toBe(200);
    }
    expect((await f.stub.d1Status()).dead, "出来事のたびには数えない").toBe(0);
    for (let i = 0; i < D1_DEAD_AFTER; i++) await ringOnce(f);
    expect((await f.stub.d1Status()).dead, "アラーム 5 回で移す").toBe(1);
    expect(await signalsLike("tail"), "後ろの記録を書いた").toBe(1);
  });

  it("知らない言い回しの誤りは、待てば通るとみなし、何度落ちても移さない", async () => {
    const f = await Factory.create("live");
    f.d1Error = "D1_ERROR: something nobody has seen before";
    d1Down(f, true);
    await fillOutbox(f, 2, "unknown");
    await go(f, 4915);
    for (let i = 0; i < D1_DEAD_AFTER + 2; i++) await ringOnce(f);
    expect(await f.stub.d1Status()).toMatchObject({ dead: 0, failing: true });
    d1Down(f, false);
    await ringOnce(f);
    expect(await signalsLike("unknown"), "戻ったら書けた").toBe(2);
  });

  it("D1 の上限の誤りでは、先頭の記録を移さない（待てば書ける）", async () => {
    const f = await Factory.create("live");
    d1Down(f, true);
    await fillOutbox(f, 2, "wait");
    await go(f, 4914);
    for (let i = 0; i < D1_DEAD_AFTER + 2; i++) await ringOnce(f);
    expect(await f.stub.d1Status()).toMatchObject({ dead: 0, failing: true });
    d1Down(f, false);
    await ringOnce(f);
    expect(await signalsLike("wait")).toBe(2);
  });

  it("送り待ちの知らせの記録は、2 回書いても 1 行", async () => {
    const f = await Factory.create("live");
    d1Down(f, true);
    expect(await f.heartbeat(null, null, "dup-session")).toBe(200);
    await runInDurableObject(f.stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO outbox (record, dispatched)
         SELECT record, dispatched FROM outbox WHERE record LIKE '%session_signals%'`,
      );
    });
    d1Down(f, false);
    await f.advance(RETRY_MS);
    expect(
      await count("SELECT COUNT(*) AS n FROM session_signals WHERE session_id = 'dup-session'"),
    ).toBe(1);
    expect((await f.stub.d1Status()).pending).toBe(0);
  });
});

/** 送り待ちに、D1 に書く記録（session_signals の 1 行）を 1 つ、オーケストレーターの defer で積む（アラームも掛かる） */
const deferSignal = (f: Factory, session: string) =>
  f.stub.defer([
    {
      sql: `INSERT INTO session_signals (kind, session_id, hook, at, received_at, repository)
            VALUES ('alive', ?, 'PostToolUse', ?, ?, 'test')`,
      params: [session, f.now, f.now],
    },
  ]);

/** 時間帯ごとに、D1 に書けた prefix の行の数（アラームを 1 つずつ鳴らし、鳴らした時刻の時間帯に足す） */
async function ringUntilWritten(
  f: Factory,
  prefix: string,
  total: number,
  perHour: Map<number, number>,
  limit = 500,
): Promise<void> {
  let before = await signalsLike(prefix);
  for (let i = 0; i < limit && before < total; i++) {
    await ringOnce(f);
    const after = await signalsLike(prefix);
    const hour = Math.floor(f.now / HOUR_MS);
    perHour.set(hour, (perHour.get(hour) ?? 0) + after - before);
    before = after;
  }
}

describe("D1 が戻った後の書き戻しのペース（Issue #284）", () => {
  it("送り待ちの 5,000 行は、どの時間帯でも上限を超えずに書かれ、最後には全部書かれる", async () => {
    const f = await Factory.create("live");
    f.extraVars = { D1_WRITE_ROWS_PER_HOUR: "1000" };
    d1Down(f, true);
    await fillOutbox(f, 4_999, "pace");
    await deferSignal(f, "pace-last");
    d1Down(f, false);

    // 1 つめの時間帯: 1 回のアラームは FLUSH_MAX_BATCHES まで。続きの DRAIN_MS 後で上限に届いて止める
    await ringOnce(f);
    expect(await signalsLike("pace"), "1 回のアラームの上限の分").toBe(FLUSH_MAX_BATCHES * 50);
    expect(await f.alarmAt(), "続きはすぐ").toBe(f.now + DRAIN_MS);
    await ringOnce(f);
    expect(await signalsLike("pace"), "この時間帯の上限で止めた").toBe(1_000);
    expect(await f.alarmAt(), "次の時間帯の始まりに掛ける（RETRY_MS 後に詰めない）").toBe(
      nextHourAt(f.now),
    );
    const status = await f.stub.d1Status();
    expect(status).toMatchObject({ writtenThisHour: 1_000, rowsPerHour: 1_000, pending: 4_000 });
    // 残り 4,000 行は、10〜13 時の 4 つの時間帯で書く
    expect(status.drainEndsAt, "書き終える見込み").toBe(nextHourAt(f.now) + 3 * HOUR_MS);

    const perHour = new Map<number, number>([[Math.floor(f.now / HOUR_MS), 1_000]]);
    await ringUntilWritten(f, "pace", 5_000, perHour);
    expect(await signalsLike("pace"), "最後には全部書いた").toBe(5_000);
    expect(perHour.size, "5 つの時間帯に分けて書いた").toBe(5);
    for (const [hour, rows] of perHour) {
      expect(rows, `時間帯 ${hour} に書いた行`).toBeLessThanOrEqual(1_000);
    }
    expect(await f.stub.d1Status()).toMatchObject({ pending: 0, drainEndsAt: null });
  });

  it("書き戻しの間に積んだ新しい記録は、溜めた記録より後に書かれる", async () => {
    const f = await Factory.create("live");
    f.extraVars = { D1_WRITE_ROWS_PER_HOUR: "1000" };
    d1Down(f, true);
    await fillOutbox(f, 1_500, "old");
    await deferSignal(f, "old-last");
    d1Down(f, false);
    await ringOnce(f);
    await ringOnce(f);
    expect(await signalsLike("old"), "この時間帯の上限で止めた").toBe(1_000);

    // 上限で止めている間に、新しい記録が来る
    for (let i = 0; i < 3; i++) await deferSignal(f, `new-${i}`);
    expect(await signalsLike("new"), "溜めた記録より先には書かない").toBe(0);

    await ringUntilWritten(f, "new", 3, new Map());
    expect(await signalsLike("old")).toBe(1_501);
    expect(await signalsLike("new")).toBe(3);
    const order = await env.DB.prepare(
      `SELECT
         (SELECT MAX(id) FROM session_signals WHERE session_id LIKE 'old-%') AS old_last,
         (SELECT MIN(id) FROM session_signals WHERE session_id LIKE 'new-%') AS new_first,
         (SELECT MAX(received_at) FROM session_signals WHERE session_id LIKE 'old-%') AS old_at,
         (SELECT MIN(received_at) FROM session_signals WHERE session_id LIKE 'new-%') AS new_at`,
    ).first<{ old_last: number; new_first: number; old_at: number; new_at: number }>();
    expect(order!.new_first, "D1 の行の順").toBeGreaterThan(order!.old_last);
    expect(order!.new_at, "時刻の順").toBeGreaterThan(order!.old_at);
  });

  it("書き戻しの間も、新しい出来事の「すること」（起動）は待たされずに送られる", async () => {
    const f = await Factory.create("live");
    f.extraVars = { D1_WRITE_ROWS_PER_HOUR: "1000" };
    d1Down(f, true);
    await fillOutbox(f, 3_000, "busy");
    await deferSignal(f, "busy-last");
    d1Down(f, false);
    await ringOnce(f);
    await ringOnce(f);
    const paused = await f.alarmAt();
    expect(paused, "上限で止めた").toBe(nextHourAt(f.now));

    await go(f, 4921);
    await f.settle();
    expect(f.now, "次の時間帯の前").toBeLessThan(paused!);
    expect(f.fire.fired, "見直して起動した").toBe(1);
    expect(await signalsLike("busy"), "溜めた記録は上限のまま").toBe(1_000);
    expect(
      await count("SELECT COUNT(*) AS n FROM director_actions WHERE issue = 4921"),
      "起動の記録は、溜めた記録の後で書く",
    ).toBe(0);
  });

  it("/state の d1 に、この時間帯に書いた行・上限・書き終える見込みが出る。送り待ちが空なら見込みは null", async () => {
    const f = await Factory.create("live");
    const empty = await f.stub.d1Status();
    expect(empty).toMatchObject({
      pending: 0,
      writtenThisHour: 0,
      rowsPerHour: 20_000,
      drainEndsAt: null,
    });

    await deferSignal(f, "state-1");
    expect((await f.stub.d1Status()).drainEndsAt, "この時間帯の枠に収まる").toBe(f.now);
    await ringOnce(f);
    expect(await f.stub.d1Status()).toMatchObject({
      pending: 0,
      writtenThisHour: 1,
      drainEndsAt: null,
    });
  });
});
