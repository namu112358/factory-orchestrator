/**
 * 止まった会話の印（state:working）を、毎時の突き合わせから写しのキュー・受け手・偽の GitHub まで通して外す。値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_ISSUE_PAGES } from "../../src/reconcile/reconcile.ts";
import { clearRecords, Factory } from "./support/factory.ts";
import { start } from "./support/plan-flow.ts";

const DAY = 86_400_000;
const ISSUE = 8800;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 会話の AI が印を付けた Issue（AI の回は無い） */
function session(f: Factory, issue: number, days: number): void {
  f.github.labels.set(issue, new Set(["state:working"]));
  f.github.updatedAt.set(issue, Date.now() - days * DAY);
}

const asked = (f: Factory) =>
  f.statusQueue.map((m) => m.body).filter((b) => (b as { kind?: string }).kind === "stale-session");
const writesTo = (f: Factory, issue: number) =>
  f.github.writes.filter((w) => w.path.includes(`/issues/${issue}/`)).map((w) => w.method);

describe("止まった会話の印", () => {
  it("3 日動きの無い Issue から外し、理由を 1 回だけ書く。動いている Issue は触らない", async () => {
    const f = await Factory.create("live");
    session(f, ISSUE, 4);
    session(f, ISSUE + 1, 2);
    await f.cron();
    expect(asked(f)).toEqual([{ kind: "stale-session", issue: ISSUE }]);
    await f.pump();
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
    expect(f.github.comments.get(ISSUE)).toEqual([expect.stringContaining("state:working")]);
    expect(f.github.labelsOf(ISSUE + 1)).toEqual(["state:working"]);
    await f.cron();
    expect(asked(f)).toEqual([]);
  });

  it("積んだ後に会話が動いたら外さない", async () => {
    const f = await Factory.create("live");
    session(f, ISSUE, 4);
    await f.cron();
    f.github.updatedAt.set(ISSUE, Date.now());
    await f.pump();
    expect(writesTo(f, ISSUE)).toEqual([]);
  });

  it("AI の回が持っている Issue は、動きが無くても外さない", async () => {
    const f = await Factory.create("live");
    await start(f, ISSUE);
    f.github.labels.set(ISSUE, new Set(["next:implement", "state:working"]));
    f.github.updatedAt.set(ISSUE, Date.now() - 4 * DAY);
    const before = f.github.writes.length;
    await f.cron();
    expect(asked(f)).toHaveLength(1);
    await f.pump();
    expect(f.github.labelsOf(ISSUE)).toContain("state:working");
    expect(f.github.comments.get(ISSUE)).toBeUndefined();
    expect(f.github.writes.slice(before)).toEqual([]);
  });

  it("影では書かない", async () => {
    const f = await Factory.create("shadow");
    session(f, ISSUE, 4);
    await f.cron();
    await f.pump();
    expect(writesTo(f, ISSUE)).toEqual([]);
  });

  it("外すのが 5xx なら受け直し、次に外す", async () => {
    const f = await Factory.create("live");
    session(f, ISSUE, 4);
    await f.cron();
    f.github.failNext = { count: 1, status: 502 };
    await f.pump();
    await f.advance(3_600_000);
    await f.pump();
    expect(f.github.labelsOf(ISSUE)).toEqual([]);
    expect(f.github.comments.get(ISSUE)).toHaveLength(1);
  });

  it("一覧を読み切れない回は積まない", async () => {
    const f = await Factory.create("live");
    for (let i = 0; i < 100 * MAX_ISSUE_PAGES; i++) f.github.labels.set(20_000 + i, new Set());
    session(f, 30_000, 4);
    await f.cron();
    expect(asked(f)).toEqual([]);
  });
});
