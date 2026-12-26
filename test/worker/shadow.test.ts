/**
 * 影（DIRECTOR_MODE が live でない）の経路をまとめて確かめる。出来事を受けてから、見直し・送る口・キューの受け手・
 * 人待ちの知らせと再通知・毎時の突き合わせとまとめまで通し、偽の GitHub の書き込み・偽の `/fire`・Slack が 1 回も呼ばれないこと、
 * しようとした書き込み（起動・ラベル・ステータス）が `queries/shadow-writes.sql` で引けることを確かめる。値はすべて作り物。
 */
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import shadowWrites from "../../queries/shadow-writes.sql?raw";
import type { Director } from "../../src/director/director.ts";
import type {
  FireRequest,
  LabelSync,
  ReadyRequest,
  StatusRequest,
} from "../../src/dispatch/core/dispatch.ts";
import { FIRE_QUEUE_NAME, GITHUB_SYNC_QUEUE_NAME } from "../../src/dispatch/dispatch.ts";
import { handleFireBatch } from "../../src/dispatch/fire.ts";
import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import type { DmNotice, SlackNotice } from "../../src/slack/core/slack.ts";
import {
  handleSlackBatch,
  runDigest,
  SLACK_QUEUE_NAME,
  type SlackEnv,
} from "../../src/slack/slack.ts";
import { clearRecords, Factory, HOUR, rows } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { checks, implemented, poke, SHA, start } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type Patchable = { notify: (notices: DmNotice[]) => Promise<void> };

/** 外へ出る呼び出しを数える fetch（どこへも出さない） */
function counter() {
  const calls: string[] = [];
  const fetch = (input: RequestInfo | URL): Promise<Response> =>
    promiseOf(() => {
      calls.push(String(input instanceof Request ? input.url : input));
      return Response.json({ ok: true });
    });
  return { calls, fetch };
}

/** Slack に送る設定がそろった env。影の印（DIRECTOR_MODE）は f の値 */
const slackEnv = (f: Factory): SlackEnv =>
  ({
    ...f.workerEnv(),
    SLACK_BOT_TOKEN: "xoxb-test-not-a-real-token",
    SLACK_USERS: JSON.stringify({ someone: "U0AAAAAAA" }),
    SLACK_DIGEST_CHANNEL: "C0CCCCCCC",
  }) as SlackEnv;

let messageSeq = 0;
/** キューの受け手に 1 つの batch を渡し、受け取り・受け直しの結果を返す */
async function deliver(
  queue: string,
  bodies: unknown[],
  handle: (b: MessageBatch<unknown>) => Promise<void>,
) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: `m-${++messageSeq}`, timestamp: new Date(), body, attempts: 1 })),
  );
  const ctx = createExecutionContext();
  await handle(batch);
  return getQueueResult(batch, ctx);
}

/**
 * 影の試験の台。ステータスを書く設定（PLAN_WRITE_STATUS）と Slack の設定を置き、DM の知らせを送る口（notify）を数える。
 * live なら書き込み・起動・送信が起きる設定にしておき、影がそれを止めることを確かめる
 */
async function shadowFactory() {
  const f = await Factory.create("shadow");
  f.extraVars = { PLAN_WRITE_STATUS: "true" };
  const box = { notified: 0 };
  await runInDurableObject(f.stub, (instance: Director) => {
    (instance as unknown as Patchable).notify = () =>
      promiseOf(() => {
        box.notified++;
      });
  });
  return { f, box };
}

/**
 * 影のまま、2 つの Issue を流す。
 * - 3001: 実装の回を取り、失敗で終える → 人待ち（知らせる理由あり）→ 再通知の時刻まで進める
 * - 3002: 実装の回が PR を作る → レビュー待ち → 頭の commit で両方が通る（Ready にしようとする）
 */
async function runShadowFlow(f: Factory) {
  const token = await start(f, 3001);
  expect(await f.done(3001, 1, "failed", token)).toBe(200);
  await f.settle();
  expect(await f.planOf(3001)).toMatchObject({ phase: "human-wait", wait: "routine-failed" });

  await implemented(f, 3002);
  checks(f, SHA(3002), "success");
  await poke(f, 3002);
  await f.settle();

  // 人待ちの再通知（入ってから 24 時間後）まで進め、毎時の突き合わせも流す
  await f.advance(25 * HOUR);
  await f.cron();
  await f.settle();
}

describe("影の経路（Issue #286）", () => {
  it("出来事から見直し・送る口・キューの受け手・人待ちの知らせ・突き合わせ・まとめまで通しても、GitHub の書き込み・/fire・Slack を 1 回も呼ばない", async () => {
    const { f, box } = await shadowFactory();
    await runShadowFlow(f);

    // オーケストレーター: 送る口（キュー）にも、DM の知らせの口にも渡さない
    expect(f.dispatchSizes, "送る口に渡さない").toEqual([]);
    expect(f.fireQueue, "起動の依頼を出さない").toEqual([]);
    expect(f.syncQueue, "ラベルの写しを出さない").toEqual([]);
    expect(f.readyQueue, "Ready の頼みを出さない").toEqual([]);
    expect(f.statusQueue, "ステータスの頼みを出さない").toEqual([]);
    expect(box.notified, "DM の知らせを渡さない").toBe(0);

    // キューの受け手: live の間に積まれて遅れて届いた頼みでも、影なら外へ出さずに受け取る
    const fire: FireRequest = { issue: 3001, run: 2, job: "implement" };
    const sync: LabelSync = { issue: 3001, add: ["state:needs-help"], remove: [], seq: 99 };
    const ready: ReadyRequest = {
      kind: "ready",
      issue: 3002,
      pr: 102,
      sha: SHA(3002),
      owner: "someone",
      review: true,
    };
    const status: StatusRequest = { kind: "status", issue: 3002, name: "In review" };
    const fireOut = counter();
    const fired = await deliver(FIRE_QUEUE_NAME, [fire], (b) =>
      handleFireBatch(b, f.workerEnv(), { fetch: fireOut.fetch, director: f.stub }),
    );
    expect(fired.retryMessages).toEqual([]);
    const githubOut = counter();
    const synced = await deliver(GITHUB_SYNC_QUEUE_NAME, [sync, ready, status], (b) =>
      handleGithubSyncBatch(b, f.workerEnv(), { fetch: githubOut.fetch, director: f.stub }),
    );
    expect(synced.retryMessages).toEqual([]);
    expect(synced.explicitAcks, "みな受け取って終える").toHaveLength(3);
    expect(fireOut.calls, "/fire を呼ばない").toEqual([]);
    expect(githubOut.calls, "GitHub を呼ばない").toEqual([]);

    // 知らせの受け手: DM（入りと再通知）とまとめを渡しても、Slack も GitHub も呼ばない
    const digestQueue: unknown[] = [];
    const digestEnv = {
      ...f.workerEnv(),
      SLACK_QUEUE: {
        send: (body: unknown) => {
          digestQueue.push(body);
          return Promise.resolve();
        },
      },
    } as unknown as Env;
    expect(
      await runDigest(
        digestEnv,
        f.now,
        [{ issue: 3001, title: "題", people: ["someone"], open: true }],
        f.stub,
      ),
      "まとめは作る（送るのは受け手）",
    ).toMatchObject({ status: "queued" });
    const dm: DmNotice = { kind: "dm", id: "shadow-dm", issue: 3001, reason: "help", pr: null };
    const remind: DmNotice = { ...dm, id: "shadow-dm:remind", remind: true };
    const slackOut = counter();
    const notices = [dm, remind, ...(digestQueue as SlackNotice[])];
    const slack = await deliver(SLACK_QUEUE_NAME, notices, (b) =>
      handleSlackBatch(b, slackEnv(f), {
        fetch: slackOut.fetch,
        director: { isHumanEntry: () => Promise.resolve(true) },
      }),
    );
    expect(slack.explicitAcks).toHaveLength(notices.length);
    expect(slackOut.calls, "Slack も GitHub も呼ばない").toEqual([]);

    // 外: 偽の GitHub に書き込みが無く、偽の /fire も呼ばれない
    expect(f.github.writes, "GitHub の書き込みは 0 回").toEqual([]);
    expect(f.fire.calls, "/fire は 0 回").toEqual([]);

    // 送らなかったことは、記録に残る（起動の捨て・知らせの not-live）
    expect(
      await rows(
        "SELECT result FROM routine_fire_attempts WHERE issue = 3001 AND run = 2 ORDER BY called_at",
      ),
    ).toEqual([{ result: "dropped-shadow" }]);
    expect(
      await rows(
        "SELECT DISTINCT result, detail FROM slack_notices WHERE kind IN ('dm', 'digest') ORDER BY result",
      ),
      "Slack の知らせは、みな not-live で送らない",
    ).toEqual([{ result: "skipped", detail: "not-live" }]);
  });

  it("影のときにしようとした起動・ラベル・ステータスの書き込みが、queries/shadow-writes.sql で Issue・時刻・種類・中身として引ける", async () => {
    const { f } = await shadowFactory();
    const t0 = f.now;
    await runShadowFlow(f);
    expect(f.github.writes, "GitHub に書いていない").toEqual([]);

    type Row = {
      repository: string;
      issue: number;
      at: number;
      kind: string;
      job: string | null;
      run: number | null;
      label_add: string | null;
      label_remove: string | null;
      pr: number | null;
      sha: string | null;
      status_name: string | null;
      reason: string;
      source: string;
    };
    const found = (await env.DB.prepare(shadowWrites).all<Row>()).results;

    for (const r of found) {
      expect(r.repository).toBe(FAKE_REPOSITORY);
      expect(r.at, "時刻は流した間").toBeGreaterThanOrEqual(t0);
      expect(r.at).toBeLessThanOrEqual(f.now);
    }
    const of = (issue: number, kind: string) =>
      found.filter((r) => r.issue === issue && r.kind === kind);

    expect(of(3001, "fire")).toEqual([
      expect.objectContaining({
        job: "implement",
        run: 1,
        source: "director_actions",
        reason: expect.stringMatching(/^plan:/u),
      }),
    ]);
    expect(of(3002, "fire")).toEqual([expect.objectContaining({ job: "implement", run: 1 })]);

    // 影では GitHub のラベルが変わらないので、見直しのたびに同じ写しを決め直すことがある
    const labels3001 = of(3001, "label").map((r) => ({
      add: JSON.parse(r.label_add ?? "[]") as string[],
      remove: JSON.parse(r.label_remove ?? "[]") as string[],
    }));
    expect(labels3001).toContainEqual({ add: ["state:working"], remove: [] });
    expect(labels3001.some((l) => l.add.includes("state:needs-help"))).toBe(true);

    const statuses3001 = of(3001, "status");
    expect(statuses3001.length).toBeGreaterThan(0);
    expect(statuses3001.every((r) => r.source === "plan_shadow" && r.status_name !== null)).toBe(
      true,
    );
    expect(statuses3001.map((r) => r.status_name)).toContain("In progress");

    expect(of(3002, "ready")).toEqual([
      expect.objectContaining({ pr: 102, sha: SHA(3002), source: "director_actions" }),
    ]);

    expect(found.map((r) => r.at)).toEqual(found.map((r) => r.at).sort((a, b) => a - b));
  });
});
