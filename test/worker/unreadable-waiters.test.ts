/**
 * GitHub で読めない待ちを枠の候補から外し、後ろの待ちを起動する（Issue #1617）。値はすべて作り物
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { approvable, checks, fired, GO, poke, put, SHA, STOP } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("先頭の待ちを GitHub で読めないとき", () => {
  /** 全体の枠は 1 つ */
  async function factory(): Promise<Factory> {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "9", WIP_LIMIT_TOTAL: "1" };
    return f;
  }

  type QueueRow = { issue: number; waiting_since: number | null; queue_rank: number | null };

  /** 待ちの並びと、使った回 */
  const ledgerOf = (f: Factory, issue: number) =>
    runInDurableObject(f.stub, (_i, { storage: { sql } }) => ({
      queue: sql
        .exec<QueueRow>(
          "SELECT issue, waiting_since, queue_rank FROM plan_issues WHERE issue = ?",
          issue,
        )
        .one(),
      runs: sql
        .exec("SELECT run, job FROM plan_runs WHERE issue = ? ORDER BY run", issue)
        .toArray(),
    }));

  const markedCount = (f: Factory) =>
    runInDurableObject(
      f.stub,
      (_i, { storage: { sql } }) =>
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM plan_issues WHERE unreadable_since IS NOT NULL",
          )
          .one().n,
    );

  const working = async (f: Factory) =>
    (await f.stub.planSnapshot()).filter((s) => s.turn === "ai").map((s) => s.issue);

  it.each([
    ["404", { status: 404 }],
    ["410", { status: 410 }],
    ["番号の違う Issue", { movedTo: 5599 }],
  ])(
    "%s が返る先頭を飛ばして後ろが起動し、読めるようになった先頭は、枠を超えずに元の並びで待つ",
    async (_name, answer) => {
      const f = await factory();
      await put(f, [5501, 5502, 5503, 5504], GO);
      f.github.labels.set(5599, new Set(GO));
      f.github.unreadable.set(5502, answer);
      await put(f, [5501], STOP);
      expect(fired(f, [5502, 5503, 5504])).toEqual([5503]);

      f.github.unreadable.clear();
      await poke(f, 5502);
      await f.settle();
      expect(await working(f), "枠は 1 つのまま").toEqual([5503]);
      expect(await f.planOf(5502)).toMatchObject({ turn: "waiting" });
      await put(f, [5503], STOP);
      expect(await working(f)).toEqual([5502]);
      expect(fired(f, [5504])).toEqual([]);
    },
  );

  it("500 が続く先頭は 3 回目の失敗で飛ばし、読めるようになれば、並びも回も失わずに進む", async () => {
    const f = await factory();
    await approvable(f, 5511);
    await put(f, [5512], GO);
    checks(f, SHA(5511), "failure");
    await poke(f, 5511);
    await f.settle();
    await put(f, [5513, 5514], GO);
    const before = await ledgerOf(f, 5511);
    expect(before.runs).toHaveLength(1);
    expect(before.queue.waiting_since).not.toBeNull();

    f.github.unreadable.set(5511, { status: 500 });
    await put(f, [5512], STOP);
    await f.advance(MIN);
    await f.settle();
    expect(fired(f, [5513, 5514]), "2 回目の失敗まで").toEqual([]);
    await f.advance(2 * MIN);
    await f.settle();
    expect(fired(f, [5513, 5514])).toEqual([5513]);

    f.github.unreadable.clear();
    await f.cron();
    await f.settle();
    expect(await working(f), "枠は 1 つのまま").toEqual([5513]);
    expect(await ledgerOf(f, 5511)).toEqual(before);
    await put(f, [5513], STOP);
    expect(await working(f)).toEqual([5511]);
    expect((await ledgerOf(f, 5511)).runs).toEqual([...before.runs, { run: 2, job: "fix" }]);
    expect(fired(f, [5514])).toEqual([]);
  });

  it("短い障害が直った後に枠が空けば、ほかに待ちが無いとき、毎時の突き合わせを待たずに読み直して起動する", async () => {
    const f = await factory();
    f.extraVars = { WIP_LIMIT_PER_OWNER: "9", WIP_LIMIT_TOTAL: "2" };
    await put(f, [5531, 5532, 5533], GO);
    f.github.unreadable.set(5533, { status: 500 });
    await put(f, [5531], STOP);
    await f.advance(MIN);
    await f.settle();
    await f.advance(2 * MIN);
    await f.settle();
    expect(await markedCount(f)).toBe(1);

    f.github.unreadable.clear();
    await put(f, [5532], STOP);
    expect(await working(f)).toEqual([5533]);
    expect(await markedCount(f)).toBe(0);
  });

  it("見つからない待ちが 2 件続いても、続く毎時の突き合わせで後ろの待ちが起動する", async () => {
    const f = await factory();
    await put(f, [5521, 5522, 5523, 5524], GO);
    for (const issue of [5522, 5523]) f.github.unreadable.set(issue, { status: 404 });
    await put(f, [5521], STOP);
    expect(fired(f, [5524]), "2 件目は、ほかを読めるまで飛ばさない").toEqual([]);
    await f.cron();
    await f.settle();
    expect(fired(f, [5522, 5523, 5524])).toEqual([5524]);
  });

  it("どの待ちも読めなければ、1 つの空きへの読みは待ちの件数によらず、毎時の突き合わせでも 1 件しか外さない", async () => {
    async function readsInOutage(waiting: readonly number[]) {
      const f = await factory();
      await put(f, [5600, ...waiting], GO);
      for (const issue of waiting) f.github.unreadable.set(issue, { status: 500 });
      const before = f.github.calls.length;
      await put(f, [5600], STOP);
      await f.advance(30 * MIN);
      await f.settle();
      const read = f.github.calls
        .slice(before)
        .filter((c) => waiting.some((issue) => c.path.endsWith(`/issues/${issue}`))).length;

      f.github.unreadable.set(5600, { status: 500 });
      await f.cron();
      await f.advance(30 * MIN);
      await f.settle();
      expect(fired(f, waiting)).toEqual([]);
      expect(await markedCount(f)).toBe(1);
      return read;
    }
    // 外した先頭と、起こした次の 1 件を、3 回ずつ
    const many = Array.from({ length: 12 }, (_, i) => 5601 + i);
    expect(await readsInOutage(many.slice(0, 3))).toBe(6);
    expect(await readsInOutage(many)).toBe(6);
  });
});
