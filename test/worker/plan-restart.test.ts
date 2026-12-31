/**
 * オーケストレーターが作り直されても、受けた合図は 1 回見直す。合図を台帳（plan_pending）に書いた後、アラームを張る前に
 * 落ちた場面と、見直しの途中（taken = 1）で落ちた場面を、台帳を直に書いて作る。値はすべて作り物。
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { READS_PER_ALARM, TAKEN_LEASE_MS } from "../../src/director/plan.ts";
import { Factory, PLAN_COALESCE_MS } from "./support/factory.ts";
import { GO, poke } from "./support/plan-flow.ts";
import { clearRecords, count } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** その Issue の見直しの記録（plan_shadow の engine = plan）の数 */
const reviews = (issue: number) =>
  count("SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'", issue);

/** 偽の GitHub で、その Issue を読んだ回数 */
const reads = (f: Factory, issue: number) =>
  f.github.calls.filter((c) => c.method === "GET" && c.path.includes(`/issues/${issue}`)).length;

/** 見直しの待ちを 1 行、台帳に直に書き、アラームを外す（合図を書いた後、アラームを張る前に落ちたのと同じ形） */
async function pendingWithoutAlarm(
  f: Factory,
  issue: number,
  dueAt: number,
  taken: 0 | 1,
): Promise<void> {
  await runInDurableObject(f.stub, async (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO plan_pending (issue, due_at, urgent, attempts, cause, taken)
       VALUES (?, ?, 1, 0, 'labeled', ?)`,
      issue,
      dueAt,
      taken,
    );
    await state.storage.deleteAlarm();
  });
}

describe("オーケストレーターの作り直しと見直しの待ち（Issue #202）", () => {
  it("合図を受けたら、D1 に書けなくても、アラームはいちばん近い見直しの時刻に張ってある", async () => {
    const f = await Factory.create("live");
    f.directorDbDown = true;
    f.github.labels.set(9301, new Set(GO));
    await poke(f, 9301);
    const alarm = await f.alarmAt();
    expect(alarm, "アラームがある").not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(Date.now() + PLAN_COALESCE_MS);
    f.directorDbDown = false;
    await f.settle();
    expect(await reviews(9301)).toBe(1);
  });

  it("合図を台帳に書いた直後（アラームを張る前）に作り直された → 作り直しの後の最初の呼び出しでアラームを掛け直し、見直しはちょうど 1 回", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(9302, new Set(GO));
    await pendingWithoutAlarm(f, 9302, Date.now() + PLAN_COALESCE_MS, 0);
    expect(await f.alarmAt(), "アラームが無い").toBeNull();
    await f.restart();
    expect(await f.alarmAt(), "掛け直した").toBe(Date.now() + PLAN_COALESCE_MS);
    await f.settle();
    expect(await reviews(9302)).toBe(1);
    expect(reads(f, 9302), "偽の GitHub を読んだ").toBeGreaterThan(0);
    expect(await f.planOf(9302)).toMatchObject({ turn: "ai", run: 1 });
    expect(f.fire.fired).toBe(1);
    // もう一度作り直しても、もう待ちは無いので、見直さない
    await f.restart();
    await f.settle();
    expect(await reviews(9302)).toBe(1);
  });

  it("期限の過ぎた待ちが残ったまま作り直された → すぐ鳴らして見直す", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(9303, new Set(GO));
    const due = Date.now();
    await pendingWithoutAlarm(f, 9303, due, 0);
    vi.setSystemTime(due + 10 * 60_000);
    await f.restart();
    expect(await f.alarmAt()).toBe(due);
    await f.settle();
    expect(await reviews(9303)).toBe(1);
  });

  it("見直しの途中（taken = 1）で落ちた行は、貸し出しの期限の後に 1 回見直す", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(9304, new Set(GO));
    const lease = Date.now() + TAKEN_LEASE_MS;
    await pendingWithoutAlarm(f, 9304, lease, 1);
    await f.restart();
    expect(await f.alarmAt(), "貸し出しの期限に掛け直した").toBe(lease);
    await f.settle();
    expect(await reviews(9304), "期限の前は見直さない").toBe(0);
    await f.advance(TAKEN_LEASE_MS);
    await f.settle();
    expect(await reviews(9304)).toBe(1);
    expect(f.fire.fired).toBe(1);
  });

  it("作り直しで、近いアラームを遅らせない（掛かっているアラームが待ちより早ければそのまま）", async () => {
    const f = await Factory.create("live");
    const early = Date.now() + 1_000;
    await pendingWithoutAlarm(f, 9305, Date.now() + PLAN_COALESCE_MS, 0);
    await runInDurableObject(f.stub, (_i, state) => state.storage.setAlarm(early));
    await f.restart();
    expect(await f.alarmAt()).toBe(early);
  });
});

describe("1 回のアラームで GitHub を読む回数", () => {
  it("目安を超えたら切り上げ、残りは次のアラームで見直す（Workers の外への呼び出しの上限）", async () => {
    const f = await Factory.create("shadow");
    const issues = Array.from({ length: 20 }, (_, i) => 9401 + i);
    const due = Date.now();
    for (const issue of issues) {
      f.github.labels.set(issue, new Set());
      await pendingWithoutAlarm(f, issue, due, 0);
    }
    const before = f.github.calls.length;
    await runInDurableObject(f.stub, (_instance, state) => state.storage.setAlarm(due));
    await runDurableObjectAlarm(f.stub);
    const spent = f.github.calls.length - before;
    const done = await count("SELECT COUNT(*) AS n FROM plan_shadow WHERE engine = 'plan'");
    expect(spent).toBeGreaterThanOrEqual(READS_PER_ALARM);
    expect(spent, "無料の枠の上限（50）に届かない").toBeLessThan(50);
    expect(done, "1 回では終わらない").toBeLessThan(issues.length);
    expect(await f.alarmAt(), "残りのためのアラームがある").not.toBeNull();
    await f.settle();
    expect(await count("SELECT COUNT(*) AS n FROM plan_shadow WHERE engine = 'plan'")).toBe(
      issues.length,
    );
  });
});
