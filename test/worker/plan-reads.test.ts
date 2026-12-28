/** GitHub の読みの残りで、見直しを後に回す・動き出すところを、オーケストレーターに通して確かめる（Issue #1348） */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hourOf } from "../../src/d1/core/d1-pace.ts";
import { publishIssues } from "../../src/telemetry/issue-snapshot.ts";
import { clearRecords, Factory, HOUR, MIN, rows } from "./support/factory.ts";
import { GO, label } from "./support/plan-flow.ts";

const LIMIT = 5000;
const HELD = "急ぐ見直しを後に回しました（GitHub の読みの上限）";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // 時間帯の境目をまたいで、任意の上限の数えが替わらないように
  vi.setSystemTime(Date.UTC(2026, 11, 27, 18, 5, 0));
  await clearRecords();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** 残りを答えに付け、その答えを 1 回の見直しで控えさせる */
async function remaining(f: Factory, left: number, resetAt = f.now + 30 * MIN): Promise<number> {
  f.github.rateLimit = { limit: LIMIT, remaining: left, resetAt };
  await label(f, 9700, []);
  await f.settle();
  return resetAt;
}

const spend = (f: Factory, calls: number) =>
  runInDurableObject(f.stub, (_i, state) => {
    state.storage.sql.exec(
      "INSERT INTO plan_reads (hour, calls) VALUES (?1, ?2) ON CONFLICT (hour) DO UPDATE SET calls = ?2",
      hourOf(f.now),
      calls,
    );
  });

/** 管理画面が読む控えの、見直しが全部止まっている時刻 */
const stopped = async () =>
  (
    await rows<{ until: number | null }>(
      "SELECT json_extract(snapshot, '$.stoppedUntil') AS until FROM issue_snapshots",
    )
  )[0]?.until;

/** その Issue を見直した回数 */
const reviews = async (issue: number) =>
  (await rows("SELECT id FROM plan_shadow WHERE issue = ?", issue)).length;

const watchHeld = () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  return () => warn.mock.calls.filter(([text]) => text === HELD).map(([, detail]) => detail);
};

describe("GitHub の読みの残りで見直しを後に回す", () => {
  it("残りに余裕があり、任意の上限を置いていなければ、1 時間に 2,400 回を超えて読んでも、急ぐ見直しも急がない見直しも止まらない", async () => {
    const f = await Factory.create("live");
    await remaining(f, 4000);
    await spend(f, 2_401);
    await label(f, 9701, GO);
    await f.settle();
    expect(await f.planOf(9701)).toMatchObject({ turn: "ai", run: 1 });
    f.github.labels.set(9702, new Set(GO));
    await f.stub.planSweep([9702]);
    await f.settle();
    expect(await f.planOf(9702)).toMatchObject({ turn: "ai", run: 1 });
  });

  it("残りが 40% を切ると、急がない見直しだけが枠の戻る時刻まで待つ", async () => {
    const held = watchHeld();
    const f = await Factory.create("live");
    const resetAt = await remaining(f, LIMIT * 0.4 - 1);
    f.github.labels.set(9703, new Set(GO));
    await f.stub.planSweep([9703]);
    await label(f, 9704, GO);
    await f.settle();
    expect(await f.planOf(9704), "急ぐ見直しは動く").toMatchObject({ turn: "ai", run: 1 });
    expect(await reviews(9703)).toBe(0);
    await f.advanceTo(resetAt - 1);
    expect(await reviews(9703)).toBe(0);
    await f.advanceTo(resetAt);
    await f.settle();
    expect(await f.planOf(9703)).toMatchObject({ turn: "ai", run: 1 });
    expect(held(), "急がない見直しを回したことは出さない").toEqual([]);
  });

  it("残りが 10% を切ると、急ぐ見直しも枠の戻る時刻まで待ち、過ぎたら動き出す。ログは同じ時間帯に 1 回だけ", async () => {
    const held = watchHeld();
    const f = await Factory.create("live");
    const resetAt = await remaining(f, LIMIT * 0.1 - 1);
    await label(f, 9705, GO);
    await label(f, 9706, GO);
    await f.settle();
    await f.restart();
    await label(f, 9705, GO);
    await f.settle();
    expect(await reviews(9705)).toBe(0);
    const detail = {
      reason: "rate-limit",
      until: new Date(resetAt).toISOString(),
      remaining: 499,
      limit: LIMIT,
    };
    expect(held()).toEqual([detail]);
    await f.advanceTo(resetAt - 1);
    expect(await reviews(9705)).toBe(0);

    const nextReset = resetAt + HOUR;
    f.github.rateLimit = { limit: LIMIT, remaining: LIMIT - 1, resetAt: nextReset };
    await f.advanceTo(resetAt);
    await f.settle();
    expect(await f.planOf(9705)).toMatchObject({ turn: "ai", run: 1 });
    expect(await f.planOf(9706)).toMatchObject({ turn: "ai", run: 1 });

    await remaining(f, 0, nextReset);
    await label(f, 9707, GO);
    await f.settle();
    expect(held(), "次の時間帯では、もう 1 回出す").toEqual([
      detail,
      { ...detail, until: new Date(nextReset).toISOString(), remaining: 0 },
    ]);
  });

  it("管理画面の控えには、急ぐ見直しも止まったときだけ、枠の戻る時刻を書く", async () => {
    watchHeld();
    const f = await Factory.create("live");
    await publishIssues(f.workerEnv(), { issueMeta: [], issueLabels: [] });
    const resetAt = await remaining(f, LIMIT * 0.4 - 1);
    expect(await stopped(), "急がない見直しだけが止まっている").toBeNull();
    await remaining(f, LIMIT * 0.1 - 1, resetAt);
    expect(await stopped()).toBe(resetAt);
  });

  it("GitHub が上限で断った答え（403）の残りも控え、枠の戻る時刻まで読まない", async () => {
    watchHeld();
    const f = await Factory.create("live");
    const resetAt = f.now + 30 * MIN;
    f.github.rateLimit = { limit: LIMIT, remaining: 0, resetAt };
    f.github.failNext = { count: 1, status: 403 };
    await label(f, 9708, GO);
    await f.settle();
    const reads = f.github.calls.length;
    await f.advanceTo(resetAt - 1);
    expect(f.github.calls).toHaveLength(reads);
    await f.advanceTo(resetAt);
    await f.settle();
    expect(await f.planOf(9708)).toMatchObject({ turn: "ai", run: 1 });
  });

  it("任意の上限を置いたら、急ぐ見直しは 2 倍で次の時間帯まで待ち、1 回だけログに出す", async () => {
    const held = watchHeld();
    const f = await Factory.create("live");
    f.extraVars = { PLAN_READS_PER_HOUR: "10" };
    await spend(f, 19);
    await label(f, 9709, GO);
    await f.settle();
    expect(await f.planOf(9709), "2 倍に届く前").toMatchObject({ turn: "ai", run: 1 });
    await spend(f, 20);
    await label(f, 9710, GO);
    await label(f, 9711, GO);
    await f.settle();
    expect(await reviews(9710)).toBe(0);
    const nextHour = (hourOf(f.now) + 1) * HOUR;
    expect(held()).toEqual([
      {
        reason: "reads-per-hour",
        until: new Date(nextHour).toISOString(),
        remaining: null,
        limit: null,
      },
    ]);
    await f.advanceTo(nextHour);
    await f.settle();
    expect(await f.planOf(9710)).toMatchObject({ turn: "ai", run: 1 });
  });
});
