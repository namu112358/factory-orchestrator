/**
 * 止め札（DIRECTOR_MODE が paused）。live で動いている途中に paused にしても、外へ何も書かず（影の止め方がそのまま効く）、
 * 動いているセッションを止める（`/owner` は stale・`/claim` は取らせない・`/done` の pull_request で PR を作らない）ことを
 * 確かめる。shadow では、動いているセッションを止めない。値はすべて作り物。
 */
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import type {
  CommentRequest,
  FireRequest,
  LabelSync,
  ReadyRequest,
} from "../../src/dispatch/core/dispatch.ts";
import type { UpdateBranchRequest } from "../../src/dispatch/core/update-branch.ts";
import { FIRE_QUEUE_NAME, GITHUB_SYNC_QUEUE_NAME } from "../../src/dispatch/dispatch.ts";
import { handleFireBatch } from "../../src/dispatch/fire.ts";
import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { handleClaim, handleDone, handleOwner } from "../../src/dispatch/routine.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import type { DeployIssueRequest } from "../../src/github/core/deploy-issue-request.ts";
import type { MainCiRequest } from "../../src/github/core/main-ci-request.ts";
import type { ParentIssueRequest } from "../../src/github/core/parent-issue.ts";
import type { DmNotice } from "../../src/slack/core/slack.ts";
import { handleSlackBatch, SLACK_QUEUE_NAME, type SlackEnv } from "../../src/slack/slack.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { HOUR } from "./support/inputs.ts";
import { checks, implemented, poke, SHA, start } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type Patchable = { notify: (notices: unknown[]) => Promise<void> };

/**
 * 外へ出る呼び出しを数える fetch（どこへも出さない）。calls は読む（GET）も含み、writes は書くものだけ
 * （親の Issue の受け手は、影でも捨てる中身を記録に残すために、親を読んでから捨てる）
 */
function counter() {
  const calls: string[] = [];
  const writes: string[] = [];
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    promiseOf(() => {
      const url = String(input instanceof Request ? input.url : input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      calls.push(url);
      if (method !== "GET") writes.push(`${method} ${url}`);
      return Response.json({ ok: true });
    });
  return { calls, writes, fetch: fetch as typeof globalThis.fetch };
}

let messageSeq = 0;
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

const post = (path: string, body: unknown, authorization: string) =>
  new Request(`https://worker.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization },
    body: JSON.stringify(body),
  });
const KEY = () => `Bearer ${env.ROUTINE_CLAIM_KEY}`;

async function ownerOf(f: Factory, sessionId: string): Promise<string> {
  const r = await handleOwner(post("/owner", { session_id: sessionId }, KEY()), f.workerEnv());
  expect(r.status).toBe(200);
  return (await r.json<{ owner: string }>()).owner;
}

/** PR を作る App の値をそろえた env で、pull_request の付いた `/done` を呼ぶ */
async function doneWithPull(f: Factory, issue: number, token: string) {
  const out = counter();
  const workerEnv = {
    ...f.workerEnv(),
    GITHUB_PR_APP_ID: "12345",
    GITHUB_PR_APP_PRIVATE_KEY: await testAppPem(),
  } as Env;
  const body = {
    issue,
    run: 1,
    outcome: "pr-created",
    pull_request: { head: `claude/issue-${issue}-x`, title: "feat(director): 足す", body: "本文" },
  };
  const r = await handleDone(post("/done", body, `Bearer ${token}`), workerEnv, {
    fetch: out.fetch,
    now: () => Date.now(),
  });
  return { status: r.status, body: await r.json<Record<string, unknown>>(), calls: out.calls };
}

/** 外へ出たものの数。止めた後に増えないことを確かめる */
function outbound(f: Factory, box: { notified: number }) {
  return {
    dispatched: f.dispatchSizes.length,
    fire: f.fireQueue.length,
    sync: f.syncQueue.length,
    ready: f.readyQueue.length,
    status: f.statusQueue.length,
    notified: box.notified,
    githubWrites: f.github.writes.length,
    fireCalls: f.fire.calls.length,
  };
}

async function factory(mode: Mode) {
  const f = await Factory.create(mode);
  const box = { notified: 0 };
  await runInDurableObject(f.stub, (instance: Director) => {
    (instance as unknown as Patchable).notify = () =>
      promiseOf(() => {
        box.notified++;
      });
  });
  return { f, box };
}

describe("止め札（DIRECTOR_MODE が paused）", () => {
  it("live の途中で paused にすると、見直し・送る口・人待ちの知らせ・突き合わせを通しても、外へ書かない", async () => {
    const { f, box } = await factory("live");
    const token = await start(f, 3101);
    await implemented(f, 3102);
    const before = outbound(f, box);

    f.mode = "paused";
    expect(await f.done(3101, 1, "failed", token)).toBe(200);
    checks(f, SHA(3102), "success");
    await poke(f, 3102);
    await f.settle();
    await f.advance(25 * HOUR);
    await f.cron();
    await f.settle();

    expect(await f.planOf(3101), "判定は続ける").toMatchObject({ phase: "human-wait" });
    expect(outbound(f, box)).toEqual(before);
  });

  it("キューの受け手は、live の間に積まれた頼みをどれも外へ出さずに受け取る", async () => {
    const { f } = await factory("paused");
    const fireOut = counter();
    const fire: FireRequest = { issue: 3201, run: 1, job: "implement" };
    const fired = await deliver(FIRE_QUEUE_NAME, [fire], (b) =>
      handleFireBatch(b, f.workerEnv(), { fetch: fireOut.fetch, director: f.stub }),
    );
    expect(fired.retryMessages).toEqual([]);
    expect(fireOut.calls, "/fire を呼ばない").toEqual([]);

    const requests = [
      { issue: 3201, add: ["state:needs-help"], remove: [], seq: 9 } satisfies LabelSync,
      {
        kind: "ready",
        issue: 3202,
        pr: 102,
        sha: SHA(3202),
        owner: "someone",
        review: true,
      } satisfies ReadyRequest,
      { kind: "comment", issue: 3201, run: 1, body: "決まった文" } satisfies CommentRequest,
      { kind: "update-branch", issue: 3202, pr: 102, sha: SHA(3202) } satisfies UpdateBranchRequest,
      {
        kind: "main-ci-issue",
        action: "create",
        sha: SHA(3203),
        title: "main の CI が落ちた",
        body: "印\n本文",
      } satisfies MainCiRequest,
      { kind: "main-ci-issue", action: "close", issue: 3204 } satisfies MainCiRequest,
      {
        kind: "deploy-issue",
        title: "配った後に失敗が増えた",
        body: "印\n本文",
      } satisfies DeployIssueRequest,
      { kind: "parent-issue", child: 3201 } satisfies ParentIssueRequest,
    ];
    const githubOut = counter();
    const synced = await deliver(GITHUB_SYNC_QUEUE_NAME, requests, (b) =>
      handleGithubSyncBatch(b, f.workerEnv(), { fetch: githubOut.fetch, director: f.stub }),
    );
    expect(synced.retryMessages).toEqual([]);
    expect(synced.explicitAcks, "みな受け取って終える").toHaveLength(requests.length);
    expect(githubOut.writes, "GitHub に書かない").toEqual([]);

    const slackEnv = {
      ...f.workerEnv(),
      SLACK_BOT_TOKEN: "xoxb-test-not-a-real-token",
      SLACK_USERS: JSON.stringify({ someone: "U0AAAAAAA" }),
      SLACK_DIGEST_CHANNEL: "C0CCCCCCC",
    } as SlackEnv;
    const dm: DmNotice = { kind: "dm", id: "paused-dm", issue: 3201, reason: "help", pr: null };
    const slackOut = counter();
    const slack = await deliver(SLACK_QUEUE_NAME, [dm, { ...dm, id: "r", remind: true }], (b) =>
      handleSlackBatch(b, slackEnv, {
        fetch: slackOut.fetch,
        director: { isHumanEntry: () => Promise.resolve(true) },
      }),
    );
    expect(slack.explicitAcks).toHaveLength(2);
    expect(slackOut.calls, "Slack を呼ばない").toEqual([]);
    expect(f.github.writes).toEqual([]);
  });

  it("/owner はどのセッションにも stale、/claim は取らせず、/done の pull_request では PR を作らない", async () => {
    const { f } = await factory("live");
    const token = await start(f, 3301);
    expect(await ownerOf(f, "session-3301-1")).toBe("current");

    f.mode = "paused";
    expect(await ownerOf(f, "session-3301-1"), "回の持ち主も").toBe("stale");
    expect(await ownerOf(f, "never-claimed"), "回を取ったことが無いセッションも").toBe("stale");
    const claim = await handleClaim(post("/claim", { issue: 3301, run: 1 }, KEY()), f.workerEnv());
    expect(await claim.json()).toEqual({ claimed: false, action: "exit" });

    const done = await doneWithPull(f, 3301, token);
    expect(done).toMatchObject({ status: 503, body: { reason: "not-live" } });
    expect(done.calls, "App のトークンも作らない").toEqual([]);
  });
});

describe("影（shadow）では、動いているセッションを止めない", () => {
  it("/owner は回のとおりに答え、/claim は取らせ、/done の pull_request では App に PR を作りに行く", async () => {
    const { f } = await factory("shadow");
    const token = await start(f, 3401);
    expect(await ownerOf(f, "session-3401-1")).toBe("current");
    expect(await ownerOf(f, "never-claimed")).toBe("unknown");

    const done = await doneWithPull(f, 3401, token);
    // 偽の GitHub は App のインストールを答えないので、作れずに 502 になる（止め札の 503 ではない）
    expect(done).toMatchObject({ status: 502, body: { reason: "pr-create-failed" } });
    expect(done.calls, "App のトークンを作りに行く").toContainEqual(
      expect.stringMatching(/\/installation$/u),
    );
  });
});
