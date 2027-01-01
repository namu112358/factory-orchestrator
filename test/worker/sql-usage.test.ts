/**
 * オーケストレーターの SQLite の 1 日の読み書きの行の数え。1 回の合図の数えの書き込みが 1 回の文まで・
 * 日をまたぐと新しい日の行が 0 から作られる・GET /state の sqlUsage（動きごとの数え byOp）・設定で上限を変える・
 * 毎時のまとめの 1 行・何も無い 1 時間の読み書き・GET /state の読みが済んだ Issue と送り待ちの数に比例しない・
 * 合図とアラームの読みが済んだ Issue と閉じた PR の数に比例しない。
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { digestText, isSlackNotice, type DigestNotice } from "../../src/slack/core/slack.ts";
import { runDigest } from "../../src/slack/slack.ts";
import { handleState } from "../../src/telemetry/state.ts";
import { Factory } from "./support/factory.ts";
import { HOUR, T0 } from "./support/inputs.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type UsageRow = { day: string; rows_read: number; rows_written: number };
/**
 * オーケストレーターの sql_usage_ops の、日ごとの合計（数えそのものの書き込み meter_written も足す）。
 * テストの読みは数えに入らない（本物の SQLite を直に読む）
 */
const usageRows = (f: Factory) =>
  runInDurableObject(f.stub, (_instance, state) =>
    state.storage.sql
      .exec<UsageRow>(
        `SELECT day, SUM(rows_read) AS rows_read, SUM(rows_written + meter_written) AS rows_written
         FROM sql_usage_ops GROUP BY day ORDER BY day`,
      )
      .toArray(),
  );

type OpRow = { op: string; rows_read: number; rows_written: number; meter_written: number };
/** オーケストレーターの sql_usage_ops の、今日の動きごとの行 */
const opRows = async (f: Factory): Promise<Map<string, OpRow>> =>
  new Map(
    (
      await runInDurableObject(f.stub, (_instance, state) =>
        state.storage.sql
          .exec<OpRow>(
            "SELECT op, rows_read, rows_written, meter_written FROM sql_usage_ops WHERE day = ?",
            new Date(Date.now()).toISOString().slice(0, 10),
          )
          .toArray(),
      )
    ).map((r) => [r.op, r]),
  );

/** fn の間に、動き op が使った読み・書きの行（書き出しは合図の終わりなので、fn の後に読む） */
async function opDuring(
  f: Factory,
  op: string,
  fn: () => Promise<unknown>,
): Promise<{ read: number; written: number }> {
  const before = (await opRows(f)).get(op);
  await fn();
  const after = (await opRows(f)).get(op);
  return {
    read: (after?.rows_read ?? 0) - (before?.rows_read ?? 0),
    written: (after?.rows_written ?? 0) - (before?.rows_written ?? 0),
  };
}

/** fn の間に、オーケストレーターが使った読み・書きの行の合計（数えそのものの書き込みを含む。書き出し済みの分） */
async function totalDuring(
  f: Factory,
  fn: () => Promise<unknown>,
): Promise<{ read: number; written: number }> {
  const sum = async () => {
    let read = 0;
    let written = 0;
    for (const r of (await opRows(f)).values()) {
      read += r.rows_read;
      written += r.rows_written + r.meter_written;
    }
    return { read, written };
  };
  const before = await sum();
  await fn();
  const after = await sum();
  return { read: after.read - before.read, written: after.written - before.written };
}

/** 済んだ Issue（台帳の頭と、終わった回 1 つ）と、送り待ちの記録を直に足す（数えに入らない） */
const fill = (f: Factory, done: number, outbox: number, from = 10_000) =>
  runInDurableObject(f.stub, (_instance, state) => {
    for (let i = 0; i < done; i++) {
      state.storage.sql.exec(
        `INSERT INTO plan_issues (issue, phase, turn, reviewed_at, closed_at)
         VALUES (?, 'done', 'done', ?, 1)`,
        from + i,
        i,
      );
      state.storage.sql.exec(
        `INSERT INTO plan_runs (issue, run, job, requested_at, end, ended_at)
         VALUES (?, 1, 'implement', 1, 'done', 1)`,
        from + i,
      );
    }
    for (let i = 0; i < outbox; i++) {
      state.storage.sql.exec("INSERT INTO outbox (record, dispatched) VALUES ('{}', 0)");
    }
  });

const getState = (f: Factory) =>
  handleState(
    new Request("https://worker.example/state", {
      headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
    }),
    f.workerEnv(),
  );

/** オーケストレーターの数えの書き込み（private の SqlMeter.write）を数える */
type OpWrite = { op: string; rowsRead: number; rowsWritten: number };
type Spyable = { meter: { write: (day: string, ops: OpWrite[], meter: number) => void } };
const sumOf = (ops: OpWrite[]) => ({
  read: ops.reduce((n, r) => n + r.rowsRead, 0),
  written: ops.reduce((n, r) => n + r.rowsWritten, 0),
});
const spyWrites = (f: Factory) =>
  runInDurableObject(f.stub, (instance: Director) =>
    vi.spyOn((instance as unknown as Spyable).meter, "write"),
  );

const OPEN = { metas: [] };

describe("オーケストレーターの読み書きの行の数え", () => {
  it("1 回の合図で、数えの書き込みは sql_usage_ops の日付の行へ 1 回の文だけ", async () => {
    const f = await Factory.create("live");
    const writes = await spyWrites(f);

    expect(
      await f.stub.receive({
        deliveryId: "usage-1",
        issue: 2851,
        event: { type: "ready", at: f.now },
      }),
    ).toEqual({ duplicate: false, accepted: true });

    expect(writes, "合図の中で何度 SQL を呼んでも、書き出しは終わりの 1 回").toHaveBeenCalledTimes(
      1,
    );
    expect(writes.mock.calls[0][0]).toBe("2031-01-06");
    expect(
      writes.mock.calls[0][1].map((r) => r.op),
      "合図の受け取り（と、オーケストレーターを作ったときのスキーマ作成）",
    ).toContain("signal");
    const rows = await usageRows(f);
    expect(rows.map((r) => r.day)).toEqual(["2031-01-06"]);
    expect(rows[0].rows_written, "合図の書き込み（配送の ID など）を数えた").toBeGreaterThan(0);
    expect(rows[0].rows_read).toBeGreaterThan(0);

    // 次の合図では、前の書き出しの書き込み自体も数えに入る（数え漏れにしない）
    const before = rows[0];
    await f.stub.d1Status();
    expect(writes).toHaveBeenCalledTimes(2);
    const [, ops, meter] = writes.mock.calls[1];
    expect(
      ops.map((r) => r.op),
      "読むだけの合図は 1 つの動きの行",
    ).toEqual(["state"]);
    expect(meter, "読むだけの合図でも、前の書き出しの 1 行を数える").toBeGreaterThanOrEqual(1);
    const after = (await usageRows(f))[0];
    expect(after.rows_written).toBe(before.rows_written + sumOf(ops).written + meter);
    expect(after.rows_read).toBe(before.rows_read + sumOf(ops).read);
  });

  it("日をまたいだ時刻の合図は、新しい日の行を 0 からの数えで作る（前の日の行は変えない）", async () => {
    const f = await Factory.create("live");
    vi.setSystemTime(Date.UTC(2031, 0, 6, 23, 59, 59, 999));
    await f.stub.d1Status();
    const [day6] = await usageRows(f);
    expect(day6.day).toBe("2031-01-06");

    vi.setSystemTime(Date.UTC(2031, 0, 7, 0, 0, 0, 0));
    const writes = await spyWrites(f);
    await f.stub.d1Status();
    expect(writes).toHaveBeenCalledTimes(1);
    const [, ops, meter] = writes.mock.calls[0];
    const { read, written } = sumOf(ops);
    const rows = await usageRows(f);
    expect(rows).toEqual([
      day6,
      { day: "2031-01-07", rows_read: read, rows_written: written + meter },
    ]);
    expect(rows[1].rows_read, "新しい日は、この合図の分だけ").toBeLessThan(day6.rows_read);

    const usage = await f.stub.sqlUsage();
    expect(usage.day).toBe("2031-01-07");
    expect(usage.rowsWritten).toBeGreaterThanOrEqual(written + meter);
  });

  it("GET /state の sqlUsage に、今日の読み・書きの行・上限・割合が出る", async () => {
    const f = await Factory.create("live");
    await f.stub.d1Status();

    const response = await handleState(
      new Request("https://worker.example/state", {
        headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
      }),
      f.workerEnv(),
    );
    expect(response.status).toBe(200);
    const { sqlUsage } = await response.json<{
      sqlUsage: Record<string, number | string | Record<string, unknown>>;
    }>();
    expect(Object.keys(sqlUsage).sort(byCodeUnit)).toEqual(
      [
        "alertRatio",
        "byOp",
        "day",
        "readLimit",
        "readRatio",
        "rowsRead",
        "rowsWritten",
        "writtenLimit",
        "writtenRatio",
        // 書く量を絞っているか
        "throttle",
      ].sort(byCodeUnit),
    );
    expect(sqlUsage).toMatchObject({
      day: "2031-01-06",
      readLimit: 500_000_000,
      writtenLimit: 1_000_000,
      alertRatio: 0.8,
      throttle: { active: false, since: null, ratio: 0.9 },
    });
    const rowsRead = sqlUsage.rowsRead as number;
    const rowsWritten = sqlUsage.rowsWritten as number;
    expect(rowsRead).toBeGreaterThan(0);
    expect(rowsWritten).toBeGreaterThan(0);
    expect(sqlUsage.readRatio).toBe(rowsRead / 500_000_000);
    expect(sqlUsage.writtenRatio).toBe(rowsWritten / 1_000_000);
  });

  it("上限・しきい値を環境変数で変えると、割合が変わる（合わない値は既定）", async () => {
    const f = await Factory.create("live");
    await f.stub.d1Status();
    const base = await f.stub.sqlUsage();

    f.extraVars = {
      DIRECTOR_ROWS_READ_LIMIT: "not-a-number",
      DIRECTOR_ROWS_WRITTEN_LIMIT: "1000",
      DIRECTOR_ROWS_ALERT_RATIO: "0.5",
    };
    const changed = await f.stub.sqlUsage();
    expect(changed).toMatchObject({ readLimit: 500_000_000, writtenLimit: 1000, alertRatio: 0.5 });
    expect(changed.writtenRatio).toBe(changed.rowsWritten / 1000);
    expect(changed.writtenRatio).toBeGreaterThan(base.writtenRatio ?? 0);
    expect(changed.readRatio).toBe(changed.rowsRead / 500_000_000);
  });
});

describe("動きごとの数え（Issue #309）", () => {
  it("GET /state の sqlUsage.byOp に、合図の受け取り・/state・アラームの見直しと書き戻し・数えそのものが分かれて出る", async () => {
    const f = await Factory.create("live");
    await f.stub.receive({ deliveryId: "ops-1", issue: 3091, event: { type: "ready", at: f.now } });
    const signal = await opDuring(f, "signal", () =>
      f.stub.receive({ deliveryId: "ops-2", issue: 3092, event: { type: "ready", at: f.now } }),
    );
    expect(signal.written, "配送の ID などの書き込みは、合図の受け取り").toBeGreaterThan(0);

    const state = await opDuring(f, "state", () => f.stub.d1Status());
    expect(state.read, "/state の読み").toBeGreaterThan(0);
    expect(state.written, "/state は書かない（数えの書き込みは meter）").toBe(0);

    // アラームの 1 回は、見直し・送り待ちの書き戻し・次のアラーム（alarm）に分けて数える
    const before = await opRows(f);
    expect(await runDurableObjectAlarm(f.stub), "アラームが動いた").toBe(true);
    const after = await opRows(f);
    for (const op of ["review", "outbox", "alarm"]) {
      expect(after.get(op), `アラームの中の ${op}`).toBeDefined();
    }
    expect(
      (after.get("review")?.rows_read ?? 0) - (before.get("review")?.rows_read ?? 0),
      "見直しの読み",
    ).toBeGreaterThan(0);

    const usage = await f.stub.sqlUsage();
    expect(Object.keys(usage.byOp)).toEqual(
      expect.arrayContaining(["signal", "state", "review", "outbox", "alarm", "meter", "schema"]),
    );
    expect(usage.byOp.meter.rowsRead, "数えそのものは読まない").toBe(0);
    expect(usage.byOp.meter.rowsWritten, "数えそのものの書き込み").toBeGreaterThan(0);
    // 動きごとの数えを足すと、今日の合計になる
    const ops = Object.values(usage.byOp);
    expect(ops.reduce((n, r) => n + r.rowsRead, 0)).toBe(usage.rowsRead);
    expect(ops.reduce((n, r) => n + r.rowsWritten, 0)).toBe(usage.rowsWritten);
    // 読みの多い順
    const reads = ops.map((r) => r.rowsRead);
    expect(reads).toEqual([...reads].sort((a, b) => b - a));
  });

  it("1 回の合図の数えの書き込みは 1 行（数えそのものの行は、合図の動きの行に足す）", async () => {
    const f = await Factory.create("live");
    await f.stub.d1Status();
    const writes = await spyWrites(f);
    const before = await opRows(f);
    await f.stub.d1Status();
    await f.stub.queueStats();
    expect(writes).toHaveBeenCalledTimes(2);
    const after = await opRows(f);
    // d1Status の書き出し（state の行に、前の書き出しの 1 行を足す）・queueStats の書き出し（digest の行）
    expect(after.get("state")!.meter_written - before.get("state")!.meter_written).toBe(1);
    expect(after.get("digest")!.meter_written, "d1Status の書き出しの 1 行").toBe(1);
  });

  /**
   * 何も起きていない 1 時間の目安（docs/design/director.md）。1 日に読み 500,000 行・書き 10,000 行（無料の枠の 10%）を 24 で割った値。
   * 済んだ Issue 200 件で、読み 約 400 行（毎時の突き合わせが台帳を読む分）・書き 数行
   */
  const IDLE_HOUR_READ = 20_000;
  const IDLE_HOUR_WRITTEN = 400;

  it("何も起きていない 1 時間（毎時の突き合わせと、それに伴うアラームだけ）の読み書きが、決めた値より少ない", async () => {
    const f = await Factory.create("live");
    await fill(f, 200, 0);
    await f.stub.d1Status();
    const hour = await totalDuring(f, async () => {
      await f.cron();
      await f.advance(HOUR);
      await f.stub.queueStats(); // 最後の書き出しの書き込みも数えに入れる
    });
    expect(hour.read, `読み ${hour.read} 行`).toBeLessThan(IDLE_HOUR_READ);
    expect(hour.written, `書き ${hour.written} 行`).toBeLessThan(IDLE_HOUR_WRITTEN);
    expect(hour.read, "突き合わせとアラームを数えた").toBeGreaterThan(0);
  });

  it("GET /state を 1 回読んだときの読みは、済んだ Issue の数と送り待ちの数に比例して増えない", async () => {
    const stateReads = async (done: number, outbox: number) => {
      await clearRecords();
      const f = await Factory.create("live");
      await fill(f, done, outbox);
      await f.stub.d1Status();
      const { read } = await opDuring(f, "state", async () => {
        const response = await getState(f);
        expect(response.status).toBe(200);
      });
      return read;
    };
    const small = await stateReads(10, 0);
    const done = await stateReads(200, 0);
    const outbox = await stateReads(10, 4_000);
    const both = await stateReads(200, 4_000);
    const more = await stateReads(1_000, 8_000);
    const detail = `10・0: ${small} 行／200・0: ${done} 行／10・4,000: ${outbox} 行／200・4,000: ${both} 行／1,000・8,000: ${more} 行`;
    expect(small, detail).toBeGreaterThan(0);
    expect(done - small, `済んだ Issue は上限（20 件）までしか読まない。${detail}`).toBeLessThan(
      100,
    );
    expect(outbox - small, `送り待ちは上限（50 行）までしか数えない。${detail}`).toBeLessThan(100);
    expect(more, `済んだ Issue と送り待ちを増やしても変わらない。${detail}`).toBe(both);
  });

  it("合図 1 回とアラーム 1 回の読みは、済んだ Issue と閉じた PR の数に比例して増えない", async () => {
    const reads = async (done: number, blocked: boolean) => {
      await clearRecords();
      const f = await Factory.create("live");
      await fill(f, done, 0);
      await runInDurableObject(f.stub, (_instance, { storage: { sql } }) => {
        const pull = (pr: number, open: number) => {
          sql.exec(
            "INSERT INTO pulls (pr, open, touch, touch_sha) VALUES (?, ?, '[\"src/a.ts\"]', 'a')",
            pr,
            open,
          );
          sql.exec(
            "INSERT INTO pull_revisions (pr, sha, seq, first_seen_at) VALUES (?, 'a', 1, ?)",
            pr,
            f.now,
          );
        };
        for (let i = 0; i < done; i++) pull(20_000 + i, 0);
        if (!blocked) return;
        pull(3096, 1);
        sql.exec(
          `INSERT INTO plan_issues (issue, phase, turn, job, touch, overlap_with, reviewed_at)
           VALUES (3097, 'implement', 'waiting', 'implement', '["src/a.ts"]', '[3096]', 0)`,
        );
      });
      const receive = (id: string, issue: number) =>
        f.stub.receive({ deliveryId: id, issue, event: { type: "ready", at: f.now } });
      await receive("reads-1", 3094);
      const signal = await totalDuring(f, () => receive("reads-2", 3095));
      const alarm = await totalDuring(f, async () => {
        expect(await runDurableObjectAlarm(f.stub), "アラームが動いた").toBe(true);
      });
      return { signal: signal.read, alarm: alarm.read };
    };
    for (const blocked of [false, true]) {
      const few = await reads(10, blocked);
      const many = await reads(1_000, blocked);
      const detail = `止められた待ち ${blocked}。10 件: ${JSON.stringify(few)}／1,000 件: ${JSON.stringify(many)}`;
      expect(few.signal, detail).toBeGreaterThan(0);
      expect(many, detail).toEqual(few);
    }
  });

  it("GET /state の plan には、済んでいない Issue は全部、済んだ Issue は見直した新しい順に 20 件まで出る", async () => {
    const f = await Factory.create("live");
    await fill(f, 30, 0);
    await runInDurableObject(f.stub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO plan_issues (issue, phase, turn, reviewed_at)
         VALUES (3093, 'review-wait', 'outside', 0)`,
      );
    });
    const plan = await f.stub.planSnapshot();
    const issues = plan.map((p) => p.issue);
    expect(issues).toContain(3093);
    const done = plan.filter((p) => p.turn === "done").map((p) => p.issue);
    expect(done, "見直した新しい順に 20 件（番号の小さい順に並べる）").toEqual(
      Array.from({ length: 20 }, (_, i) => 10_010 + i),
    );
    expect(issues, "番号の小さい順").toEqual([...issues].sort((a, b) => a - b));
  });
});

describe("毎時のまとめ", () => {
  const capture = () => {
    const sent: unknown[] = [];
    const queue = {
      send: (body: unknown) => {
        sent.push(body);
        return Promise.resolve();
      },
    };
    return { sent, env: { ...env, SLACK_QUEUE: queue } as unknown as Env };
  };
  const waiting = {
    working: 0,
    waiting: 1,
    oldestWaitingSince: T0,
    owners: [],
    total: null,
  };

  it("オーケストレーターの数えを載せ、しきい値を超えたときだけ 1 行足す（超えただけではまとめを出さない）", async () => {
    const f = await Factory.create("live");
    await f.stub.d1Status();
    const lineOf = async () => {
      const { sent, env: cronEnv } = capture();
      const run = await runDigest(cronEnv, T0, OPEN, {
        humanEntries: () => Promise.resolve([]),
        approvalEntries: () => Promise.resolve([]),
        queueStats: () => Promise.resolve(waiting),
        sqlUsage: () => f.stub.sqlUsage(),
      });
      expect(run.status).toBe("queued");
      const notice = sent[0] as DigestNotice;
      expect(isSlackNotice(notice)).toBe(true);
      expect(notice.sqlUsage?.day).toBe("2031-01-06");
      return notice;
    };

    const under = await lineOf();
    expect(under.sqlUsage?.writtenRatio ?? 1).toBeLessThan(0.8);

    // 書きの上限を小さくすると、しきい値を超える
    f.extraVars = { DIRECTOR_ROWS_WRITTEN_LIMIT: "1" };
    const over = await lineOf();
    expect(over.sqlUsage?.writtenLimit).toBe(1);

    const underText = digestText(under, new Map(), "owner/repo", T0);
    const overText = digestText(over, new Map(), "owner/repo", T0);
    expect(underText).not.toContain("オーケストレーターの SQLite");
    expect(
      overText
        .split("\n")
        .filter((l) => l.startsWith("オーケストレーターの SQLite: 今日の書きの行が上限の")),
    ).toHaveLength(1);

    // 人の番も待ちの列も 0 件なら、超えていても出さない
    const { sent, env: cronEnv } = capture();
    const run = await runDigest(cronEnv, T0, OPEN, {
      humanEntries: () => Promise.resolve([]),
      approvalEntries: () => Promise.resolve([]),
      queueStats: () => Promise.resolve({ ...waiting, waiting: 0, oldestWaitingSince: null }),
      sqlUsage: () => f.stub.sqlUsage(),
    });
    expect(run.status).toBe("empty");
    expect(sent).toEqual([]);
  });

  it("オーケストレーターの数えを読めなくても、まとめは出す（行を足さない）", async () => {
    const { sent, env: cronEnv } = capture();
    const run = await runDigest(cronEnv, T0, OPEN, {
      humanEntries: () => Promise.resolve([]),
      approvalEntries: () => Promise.resolve([]),
      queueStats: () => Promise.resolve(waiting),
      sqlUsage: () => Promise.reject(new Error("読めない（試験）")),
    });
    expect(run.status).toBe("queued");
    expect((sent[0] as DigestNotice).sqlUsage).toBeUndefined();
  });
});
