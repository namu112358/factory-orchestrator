/**
 * 毎時のまとめの、待ちの列と枠の数字（Issue #193）。従来の指揮と plan の指揮（DIRECTOR_ENGINE=plan）の両方で、
 * 指揮の queueStats() が置いた Issue の状態と合うか、runDigest が待ちの列だけのときに出し、何も無いときに出さないかを確かめる。
 * Slack は呼ばない（知らせのキューに渡した中身を見る）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DigestNotice } from "../../src/core/slack.ts";
import { runDigest } from "../../src/slack.ts";
import { clearRecords, Factory, issueLabel } from "./support/factory.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const GO = ["status:ready", "implement:auto"];

/** 知らせのキューに渡した中身を箱に入れる env */
function capture(f: Factory) {
  const sent: unknown[] = [];
  const queue = { send: async (body: unknown) => void sent.push(body) } as unknown as Queue;
  return { sent, env: { ...f.workerEnv(), SLACK_QUEUE: queue } as Env };
}

/** 従来の指揮で、合図を付けて待ちに入れる（枠が空いていれば関門が AI の番にする） */
async function rulesReady(f: Factory, issue: number): Promise<void> {
  f.github.labels.set(issue, new Set(GO));
  await f.webhook(issueLabel(issue, "status:ready", f.now, "labeled", f.github.labelsOf(issue)));
  await f.pump();
}

/** plan の指揮で、合図を付けて見直させる */
async function planReady(f: Factory, issue: number): Promise<void> {
  f.github.labels.set(issue, new Set(GO));
  await f.webhook(issueLabel(issue, "status:ready", f.now, "labeled", f.github.labelsOf(issue)));
  await f.settle();
}

describe("待ちの列と枠の数字（Issue #193）", () => {
  it("従来の指揮: 作業中・待ちの本数・いちばん古い待ち・人ごとの枠が、置いた Issue の状態と合う", async () => {
    const f = await Factory.create("live", "rules");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1", WIP_LIMIT_TOTAL: "4" };
    await rulesReady(f, 9931);
    const firstWait = f.now;
    await rulesReady(f, 9932);
    await f.advance(10 * 60_000);
    await rulesReady(f, 9933);
    expect(await f.stateOf(9931)).toMatchObject({ turn: "ai" });
    expect(await f.stateOf(9932)).toMatchObject({ turn: "waiting" });
    expect(await f.stateOf(9933)).toMatchObject({ turn: "waiting" });

    const q = await f.stub.queueStats();
    expect(q).toMatchObject({ working: 1, waiting: 2, total: 4 });
    expect(q.oldestWaitingSince).toBe(firstWait);
    expect(q.owners).toHaveLength(1);
    expect(q.owners[0]).toMatchObject({ used: 1, limit: 1 });
    expect(q.owners[0].refine).toBeUndefined();
  });

  it("plan の指揮: plan_issues から数え、リファインメントの枠を分ける", async () => {
    const f = await Factory.create("live", "plan");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1", WIP_LIMIT_REFINE_PER_OWNER: "2" };
    await planReady(f, 9941);
    await planReady(f, 9942);
    expect(await f.planOf(9941)).toMatchObject({ turn: "ai" });
    expect(await f.planOf(9942)).toMatchObject({ turn: "waiting" });

    const q = await f.stub.queueStats();
    expect(q).toMatchObject({ working: 1, waiting: 1, total: null });
    expect(q.oldestWaitingSince).not.toBeNull();
    expect(q.owners).toEqual([
      expect.objectContaining({ used: 1, limit: 1, refine: { used: 0, limit: 2 } }),
    ]);
  });

  it("runDigest: 人の番・Approve 待ちが無くても、待ちの列があれば queued。先頭に待ちの列の行を載せる", async () => {
    const f = await Factory.create("live", "rules");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    await rulesReady(f, 9951);
    await rulesReady(f, 9952);
    const { sent, env } = capture(f);
    const run = await runDigest(env, f.now, [], f.stub);
    expect(run).toEqual({ status: "queued", count: 0 });
    const notice = sent[0] as DigestNotice;
    expect(notice).toMatchObject({ kind: "digest", count: 0, queue: { working: 1, waiting: 1 } });
  });

  it("runDigest: 作業中だけ・何も無いときは empty", async () => {
    const f = await Factory.create("live", "rules");
    const { sent, env } = capture(f);
    expect(await runDigest(env, f.now, [], f.stub)).toEqual({ status: "empty", count: 0 });
    await rulesReady(f, 9961);
    expect(await f.stateOf(9961)).toMatchObject({ turn: "ai" });
    expect(await runDigest(env, f.now, [], f.stub)).toEqual({ status: "empty", count: 0 });
    expect(sent).toEqual([]);
  });
});
