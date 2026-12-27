/**
 * 止まった会話の印（state:working）を、毎時の突き合わせから写しのキュー・受け手・偽の GitHub まで通して外す。値はすべて作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LabelDirector } from "../../src/dispatch/deps.ts";
import { handleStaleSession } from "../../src/dispatch/stale-session.ts";
import { clearRecords, Factory } from "./support/factory.ts";
import type { FakePull } from "./support/fake-github.ts";
import { SHA, start } from "./support/plan-flow.ts";

const DAY = 86_400_000;
const ISSUE = 8800;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 会話の AI が印を付けた、担当者のいる Issue（AI の回は無い） */
function session(f: Factory, issue: number, days: number): void {
  f.github.labels.set(issue, new Set(["state:working"]));
  f.github.issueAssignees.set(issue, ["dev-a"]);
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
    f.github.issueAssignees.set(ISSUE, ["dev-a"]);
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

  it("影では、AI の回が持っているかをオーケストレーターに聞かない", async () => {
    const heldByAi = vi.fn(() => Promise.resolve(false));
    const ack = vi.fn();
    const fetch = vi.fn();
    await handleStaleSession(
      { attempts: 1, ack } as unknown as Message<unknown>,
      { kind: "stale-session", issue: ISSUE },
      {
        env: { ...env, DIRECTOR_MODE: "shadow" } as unknown as Env,
        director: { heldByAi } as unknown as LabelDirector,
        d: { fetch, now: Date.now },
      },
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(heldByAi).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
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

  it("Refs の PR が開いている間と、マージの直後は外さず、マージから 3 日たったら外す", async () => {
    const f = await Factory.create("live");
    session(f, ISSUE, 4);
    const pull: FakePull = {
      number: 900,
      ref: "claude/session",
      sha: SHA(900),
      state: "open",
      draft: false,
      mergedAt: null,
      body: `Refs #${ISSUE}`,
    };
    f.github.pulls.push(pull);
    const hour = async () => {
      await f.cron();
      await f.pump();
      return f.github.labelsOf(ISSUE);
    };
    expect(await hour()).toEqual(["state:working"]);
    pull.state = "closed";
    pull.mergedAt = new Date(Date.now()).toISOString();
    expect(await hour()).toEqual(["state:working"]);
    vi.setSystemTime(Date.now() + 3 * DAY);
    expect(await hour()).toEqual([]);
  });

  it("timeline を読み切れない Issue からは外さない", async () => {
    const f = await Factory.create("live");
    session(f, ISSUE, 4);
    // 偽の GitHub はページを分けないので、1 ページ分を置けば、どのページにも続きがあるように見える
    f.github.pulls.push(
      ...Array.from({ length: 100 }, (_, i) => ({
        number: 9000 + i,
        ref: `claude/${i}`,
        sha: SHA(900),
        state: "closed" as const,
        draft: false,
        mergedAt: new Date(Date.now() - 10 * DAY).toISOString(),
        body: `Refs #${ISSUE}`,
      })),
    );
    await f.cron();
    await f.pump();
    expect(writesTo(f, ISSUE)).toEqual([]);
  });
});
