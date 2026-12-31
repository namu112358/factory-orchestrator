/**
 * 毎時のまとめの、待ちの列と枠の数字。オーケストレーターの queueStats() が、置いた Issue の状態と合うか、runDigest が待ちの列だけのときに出し、何も無いときに出さないかを確かめる。
 * Slack は呼ばない（知らせのキューに渡した中身を見る）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DigestNotice } from "../../src/slack/core/slack.ts";
import { runDigest } from "../../src/slack/slack.ts";
import { Factory } from "./support/factory.ts";
import { issueLabel } from "./support/inputs.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const GO = ["next:implement"];
const OPEN = { metas: [] };

function capture(f: Factory) {
  const sent: unknown[] = [];
  const queue = {
    send: (body: unknown) => {
      sent.push(body);
      return Promise.resolve();
    },
  } as unknown as Queue;
  return { sent, env: { ...f.workerEnv(), SLACK_QUEUE: queue } as Env };
}

/** 枠が空いていれば関門が AI の番にする */
async function planReady(f: Factory, issue: number): Promise<void> {
  f.github.labels.set(issue, new Set(GO));
  await f.webhook(issueLabel(issue, "next:implement", f.now, { others: f.github.labelsOf(issue) }));
  await f.settle();
}

describe("待ちの列と枠の数字（Issue #193）", () => {
  it("作業中・待ちの本数・いちばん古い待ち・人ごとの枠が、置いた Issue の状態と合う", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1", WIP_LIMIT_TOTAL: "4" };
    await planReady(f, 9931);
    const beforeFirstWait = f.now;
    await planReady(f, 9932);
    const afterFirstWait = f.now;
    await f.advance(10 * 60_000);
    await planReady(f, 9933);
    expect(await f.planOf(9931)).toMatchObject({ turn: "ai" });
    expect(await f.planOf(9932)).toMatchObject({ turn: "waiting" });
    expect(await f.planOf(9933)).toMatchObject({ turn: "waiting" });

    const q = await f.stub.queueStats();
    expect(q).toMatchObject({ working: 1, waiting: 2, total: 4 });
    expect(q.oldestWaitingSince).toBeGreaterThanOrEqual(beforeFirstWait);
    expect(q.oldestWaitingSince).toBeLessThanOrEqual(afterFirstWait);
    expect(q.owners).toHaveLength(1);
    expect(q.owners[0]).toMatchObject({ used: 1, limit: 1 });
  });

  it("plan_issues から数え、リファインメントの枠を分ける", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1", WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "2" };
    await planReady(f, 9941);
    await planReady(f, 9942);
    expect(await f.planOf(9941)).toMatchObject({ turn: "ai" });
    expect(await f.planOf(9942)).toMatchObject({ turn: "waiting" });

    const q = await f.stub.queueStats();
    expect(q).toMatchObject({ working: 1, waiting: 1, total: null });
    expect(q.oldestWaitingSince).not.toBeNull();
    expect(q.owners).toEqual([
      expect.objectContaining({
        used: 1,
        limit: 1,
        refinePriority: { used: 0, limit: 2 },
        refineScope: { used: 0, limit: 2 },
      }),
    ]);
  });

  it("runDigest: 人の番・Approve 待ちが無くても、待ちの列があれば queued。先頭に待ちの列の行を載せる", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    await planReady(f, 9951);
    await planReady(f, 9952);
    const { sent, env } = capture(f);
    const run = await runDigest(env, f.now, OPEN, f.stub);
    expect(run).toEqual({ status: "queued", count: 0 });
    const notice = sent[0] as DigestNotice;
    expect(notice).toMatchObject({ kind: "digest", count: 0, queue: { working: 1, waiting: 1 } });
  });

  it("runDigest: マージに進めない PR だけがあっても queued で、まとめに載せる（Issue #1999）", async () => {
    const f = await Factory.create("live");
    const { sent, env } = capture(f);
    const items = [{ pr: 7, title: "題", people: ["someone"], createdAt: f.now }];
    const blocked = { items, unread: 0 };
    const run = await runDigest(env, f.now, { metas: [], blocked }, f.stub);
    expect(run).toEqual({ status: "queued", count: 0 });
    expect((sent[0] as DigestNotice).blocked).toEqual(blocked);
  });

  it("runDigest: 作業中だけ・何も無いときは empty", async () => {
    const f = await Factory.create("live");
    const { sent, env } = capture(f);
    expect(await runDigest(env, f.now, OPEN, f.stub)).toEqual({ status: "empty", count: 0 });
    await planReady(f, 9961);
    expect(await f.planOf(9961)).toMatchObject({ turn: "ai" });
    expect(await runDigest(env, f.now, OPEN, f.stub)).toEqual({ status: "empty", count: 0 });
    expect(sent).toEqual([]);
  });
});
