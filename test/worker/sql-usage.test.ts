/**
 * 指揮の SQLite の 1 日の読み書きの行の数え（Issue #285）。1 回の合図の数えの書き込みが sql_usage の 1 行・1 回まで・
 * 日をまたぐと新しい日の行が 0 から作られる・GET /state の sqlUsage・設定で上限を変える・毎時のまとめの 1 行。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { digestText, isSlackNotice, type DigestNotice } from "../../src/core/slack.ts";
import type { Director } from "../../src/director.ts";
import { runDigest } from "../../src/slack.ts";
import { handleState } from "../../src/state.ts";
import { clearRecords, Factory, T0 } from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type UsageRow = { day: string; rows_read: number; rows_written: number };
/** 指揮の sql_usage の行（テストの読みは数えに入らない。本物の SQLite を直に読む） */
const usageRows = (f: Factory) =>
  runInDurableObject(f.stub, (_instance, state) =>
    state.storage.sql
      .exec<UsageRow>("SELECT day, rows_read, rows_written FROM sql_usage ORDER BY day")
      .toArray(),
  );

/** 指揮の数えの書き込み（private の SqlMeter.write）を数える */
type Spyable = { meter: { write: (day: string, read: number, written: number) => void } };
const spyWrites = (f: Factory) =>
  runInDurableObject(f.stub, (instance: Director) =>
    vi.spyOn((instance as unknown as Spyable).meter, "write"),
  );

describe("指揮の読み書きの行の数え", () => {
  it("1 回の合図で、数えの書き込みは sql_usage の日付の行 1 つへ 1 回だけ", async () => {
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
    const rows = await usageRows(f);
    expect(rows.map((r) => r.day)).toEqual(["2031-01-06"]);
    expect(rows[0].rows_written, "合図の書き込み（配送の ID など）を数えた").toBeGreaterThan(0);
    expect(rows[0].rows_read).toBeGreaterThan(0);

    // 次の合図では、前の書き出しの書き込み自体も数えに入る（数え漏れにしない）
    const before = rows[0];
    await f.stub.d1Status();
    expect(writes).toHaveBeenCalledTimes(2);
    const [, , written] = writes.mock.calls[1];
    expect(written, "読むだけの合図でも、前の書き出しの 1 行を数える").toBeGreaterThanOrEqual(1);
    const after = (await usageRows(f))[0];
    expect(after.rows_written).toBe(before.rows_written + written);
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
    const [, read, written] = writes.mock.calls[0];
    const rows = await usageRows(f);
    expect(rows).toEqual([day6, { day: "2031-01-07", rows_read: read, rows_written: written }]);
    expect(rows[1].rows_read, "新しい日は、この合図の分だけ").toBeLessThan(day6.rows_read);

    const usage = await f.stub.sqlUsage();
    expect(usage.day).toBe("2031-01-07");
    expect(usage.rowsWritten).toBeGreaterThanOrEqual(written);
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
    const { sqlUsage } = await response.json<{ sqlUsage: Record<string, number | string> }>();
    expect(Object.keys(sqlUsage).sort()).toEqual(
      [
        "alertRatio",
        "day",
        "readLimit",
        "readRatio",
        "rowsRead",
        "rowsWritten",
        "writtenLimit",
        "writtenRatio",
      ].sort(),
    );
    expect(sqlUsage).toMatchObject({
      day: "2031-01-06",
      readLimit: 5_000_000,
      writtenLimit: 100_000,
      alertRatio: 0.8,
    });
    const rowsRead = sqlUsage.rowsRead as number;
    const rowsWritten = sqlUsage.rowsWritten as number;
    expect(rowsRead).toBeGreaterThan(0);
    expect(rowsWritten).toBeGreaterThan(0);
    expect(sqlUsage.readRatio).toBe(rowsRead / 5_000_000);
    expect(sqlUsage.writtenRatio).toBe(rowsWritten / 100_000);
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
    expect(changed).toMatchObject({ readLimit: 5_000_000, writtenLimit: 1000, alertRatio: 0.5 });
    expect(changed.writtenRatio).toBe(changed.rowsWritten / 1000);
    expect(changed.writtenRatio).toBeGreaterThan(base.writtenRatio ?? 0);
    expect(changed.readRatio).toBe(changed.rowsRead / 5_000_000);
  });
});

describe("毎時のまとめ", () => {
  const capture = () => {
    const sent: unknown[] = [];
    const queue = { send: async (body: unknown) => void sent.push(body) };
    return { sent, env: { ...env, SLACK_QUEUE: queue } as unknown as Env };
  };
  const waiting = {
    working: 0,
    waiting: 1,
    oldestWaitingSince: T0,
    owners: [],
    total: null,
  };

  it("指揮の数えを載せ、しきい値を超えたときだけ 1 行足す（超えただけではまとめを出さない）", async () => {
    const f = await Factory.create("live");
    await f.stub.d1Status();
    const lineOf = async () => {
      const { sent, env: cronEnv } = capture();
      const run = await runDigest(cronEnv, T0, [], {
        humanEntries: async () => [],
        approvalEntries: async () => [],
        queueStats: async () => waiting,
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
    expect(underText).not.toContain("指揮の SQLite");
    expect(
      overText.split("\n").filter((l) => l.startsWith("指揮の SQLite: 今日の書きの行が上限の")),
    ).toHaveLength(1);

    // 人の番も待ちの列も 0 件なら、超えていても出さない（今の「出さない」を変えない）
    const { sent, env: cronEnv } = capture();
    const run = await runDigest(cronEnv, T0, [], {
      humanEntries: async () => [],
      approvalEntries: async () => [],
      queueStats: async () => ({ ...waiting, waiting: 0, oldestWaitingSince: null }),
      sqlUsage: () => f.stub.sqlUsage(),
    });
    expect(run.status).toBe("empty");
    expect(sent).toEqual([]);
  });

  it("指揮の数えを読めなくても、まとめは出す（行を足さない）", async () => {
    const { sent, env: cronEnv } = capture();
    const run = await runDigest(cronEnv, T0, [], {
      humanEntries: async () => [],
      approvalEntries: async () => [],
      queueStats: async () => waiting,
      sqlUsage: async () => {
        throw new Error("読めない（試験）");
      },
    });
    expect(run.status).toBe("queued");
    expect((sent[0] as DigestNotice).sqlUsage).toBeUndefined();
  });
});
