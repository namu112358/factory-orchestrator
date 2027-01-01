/**
 * オーケストレーターが 1 日の書き込みの上限に当たって止まらないための、溜め置きの上限と書く量の絞り。
 * 溜め置きが上限に達した後は細かい記録（kind: "d1"）を溜めず、番を変える記録は溜める・捨てた数を数える・
 * 書き込みの割合がしきい値を超えた後は 1 つの合図で書く行が減る・日が替わると戻る・GET /state に絞りが出る。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { Factory } from "./support/factory.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 受け口が D1 に書けなかった記録（session_signals の 1 行）の文 */
const statement = (id: string) => ({
  sql: `INSERT INTO session_signals (kind, session_id, hook, at, received_at, repository)
        VALUES ('alive', ?, 'PostToolUse', 1, 1, 'test')`,
  params: [id],
});

/** 送り待ちの記録の種類ごとの数（テストの読みは数えに入らない。本物の SQLite を直に読む） */
const outboxKinds = (f: Factory) =>
  runInDurableObject(f.stub, (_instance, state) => {
    const kinds = new Map<string, number>();
    for (const r of state.storage.sql.exec<{ record: string }>("SELECT record FROM outbox")) {
      const kind = (JSON.parse(r.record) as { kind: string }).kind;
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    return Object.fromEntries(kinds);
  });

/** 番を変える記録（番の移り）を、オーケストレーターの送り待ちへ積む（private の enqueue を直に呼ぶ） */
type Enqueueable = { enqueue: (record: Record<string, unknown>) => void };
const enqueueTransition = (f: Factory, id: string) =>
  runInDurableObject(f.stub, (instance: Director) => {
    (instance as unknown as Enqueueable).enqueue({
      kind: "transition",
      id,
      issue: 3210,
      from: "ready",
      to: "implementing",
      reason: "test",
      run: 1,
      deliveryId: null,
      at: 0,
    });
  });

type Sql = { exec: (...args: unknown[]) => { rowsWritten: number }; original?: Sql["exec"] };

/** fn の間に、オーケストレーターが SQLite に書いた行の数（cursor.rowsWritten の和。数えの書き込みも含む） */
async function rowsWrittenDuring(f: Factory, fn: () => Promise<unknown>): Promise<number> {
  const cursors: { rowsWritten: number }[] = [];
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
  return cursors.reduce((n, c) => n + c.rowsWritten, 0);
}

describe("溜め置きの上限（Issue #321）", () => {
  it("上限に達した後は細かい記録（d1）を溜めず、捨てた数を数える。番を変える記録は溜める", async () => {
    const f = await Factory.create("live");
    f.extraVars = { DIRECTOR_OUTBOX_LIMIT: "3" };

    for (let i = 0; i < 5; i++) await f.stub.defer([statement(`limit-${i}`)]);
    expect(await outboxKinds(f), "上限の 3 行まで").toEqual({ d1: 3 });

    await enqueueTransition(f, "limit-transition-1");
    await enqueueTransition(f, "limit-transition-2");
    expect(await outboxKinds(f), "番を変える記録は上限を超えても溜める").toEqual({
      d1: 3,
      transition: 2,
    });

    // 上限を超えた後の細かい記録は、番を変える記録より後でも溜めない
    await f.stub.defer([statement("limit-after")]);
    expect((await outboxKinds(f)).d1).toBe(3);

    const d1 = await f.stub.d1Status();
    expect(d1.outboxLimit).toBe(3);
    expect(d1.dropped, "上限で捨てた 3 件（絞りではない）").toEqual({
      day: "2031-01-06",
      overLimit: 3,
      throttled: 0,
    });
  });

  it("既定の上限は、1 日の書き込みの上限の 10%（ふだんは細かい記録を溜める）", async () => {
    const f = await Factory.create("live");
    await f.stub.defer([statement("default-1")]);
    expect(await outboxKinds(f)).toEqual({ d1: 1 });
    const d1 = await f.stub.d1Status();
    expect(d1.outboxLimit).toBe(100_000);
    expect(d1.dropped).toEqual({ day: "2031-01-06", overLimit: 0, throttled: 0 });

    f.extraVars = { DIRECTOR_ROWS_WRITTEN_LIMIT: "2000" };
    expect((await f.stub.d1Status()).outboxLimit).toBe(200);
  });
});

describe("書く量の絞り（Issue #321）", () => {
  it("書き込みの割合がしきい値を超えたら、日が替わるまで細かい記録と数えを書かない（1 つの合図の書く行が減る）", async () => {
    const f = await Factory.create("live");
    // ふだんの合図の書く行（送り待ちの 1 行と数えの 1 行など）
    for (let i = 0; i < 3; i++) {
      await f.stub.receive({ deliveryId: `warm-${i}`, issue: 3211, event: null });
    }
    const normalDefer = await rowsWrittenDuring(f, () => f.stub.defer([statement("normal")]));
    const normalReceive = await rowsWrittenDuring(f, () =>
      f.stub.receive({ deliveryId: "normal-receive", issue: 3211, event: null }),
    );
    expect(normalDefer, "送り待ちの行と数えの行").toBeGreaterThanOrEqual(2);
    expect((await f.stub.sqlUsage()).throttle).toEqual({ active: false, since: null, ratio: 0.9 });

    // 今日の書き込みが上限に並ぶよう上限を下げる（割合 1 > 0.9）。次の合図の終わりで絞りに入る
    const written = (await f.stub.sqlUsage()).rowsWritten;
    f.extraVars = { DIRECTOR_ROWS_WRITTEN_LIMIT: String(written) };
    await f.stub.d1Status();
    const usage = await f.stub.sqlUsage();
    expect(usage.throttle).toEqual({ active: true, since: f.now, ratio: 0.9 });
    const frozen = usage.rowsWritten;

    const outboxBefore = await outboxKinds(f);
    const throttledDefer = await rowsWrittenDuring(f, () => f.stub.defer([statement("throttled")]));
    const throttledReceive = await rowsWrittenDuring(f, () =>
      f.stub.receive({ deliveryId: "throttled-receive", issue: 3211, event: null }),
    );
    expect(throttledDefer, "捨てた数の 1 行だけ").toBeLessThanOrEqual(1);
    expect(throttledDefer).toBeLessThan(normalDefer);
    expect(throttledReceive, "数えの行を書かない").toBeLessThan(normalReceive);
    expect(await outboxKinds(f), "細かい記録は溜めない").toEqual(outboxBefore);
    expect((await f.stub.d1Status()).dropped).toMatchObject({ overLimit: 0, throttled: 1 });
    expect((await f.stub.sqlUsage()).rowsWritten, "数えを書かないので、割合も増えない").toBe(
      frozen,
    );

    // 番を変える記録は、絞っている間も溜める
    await enqueueTransition(f, "throttled-transition");
    expect((await outboxKinds(f)).transition).toBe(1);

    // 同じ日のうちは、時間がたっても絞り続ける
    vi.setSystemTime(Date.UTC(2031, 0, 6, 23, 59, 59, 999));
    await f.stub.d1Status();
    expect((await f.stub.sqlUsage()).throttle.active).toBe(true);

    // 日が替わったら戻る（新しい日の数えは 0 から）
    vi.setSystemTime(Date.UTC(2031, 0, 7, 0, 0, 1));
    await f.stub.defer([statement("next-day")]);
    expect((await f.stub.sqlUsage()).throttle).toEqual({ active: false, since: null, ratio: 0.9 });
    expect((await outboxKinds(f)).d1, "新しい日は細かい記録をまた溜める").toBe(
      (outboxBefore.d1 ?? 0) + 1,
    );
    expect((await f.stub.sqlUsage()).rowsWritten, "新しい日の数えを書く").toBeGreaterThan(0);
    const rows = await runInDurableObject(f.stub, (_instance, state) =>
      state.storage.sql.exec("SELECT 1 FROM throttle").toArray(),
    );
    expect(rows, "絞りの印を消した").toEqual([]);
  });

  it("しきい値は DIRECTOR_THROTTLE_RATIO で変えられ、GET /state の sqlUsage.throttle に出る", async () => {
    const f = await Factory.create("live");
    await f.stub.receive({ deliveryId: "ratio-1", issue: 3212, event: null });
    f.extraVars = { DIRECTOR_THROTTLE_RATIO: "2" };
    const written = (await f.stub.sqlUsage()).rowsWritten;
    f.extraVars = { DIRECTOR_THROTTLE_RATIO: "2", DIRECTOR_ROWS_WRITTEN_LIMIT: String(written) };
    await f.stub.d1Status();
    expect((await f.stub.sqlUsage()).throttle, "割合 1 はしきい値 2 を超えない").toEqual({
      active: false,
      since: null,
      ratio: 2,
    });
  });
});
