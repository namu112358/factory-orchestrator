/**
 * Slack の受け口（POST /slack）と、GITHUB_SYNC_QUEUE に残った古い押しの伝言。偽の GitHub・偽の Slack だけを呼ぶ。
 * 秘密の値・Slack の ID・ログイン名は、すべて作り物。
 */
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { GITHUB_SYNC_QUEUE_NAME } from "../../src/dispatch/dispatch.ts";
import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import worker from "../../src/index.ts";
import { rejectJson } from "../../src/ingest/rejection.ts";
import { RETIRED_TEXT } from "../../src/slack/core/slack-action.ts";
import { handleSlackPress, handleSlackRequest } from "../../src/slack/slack-action.ts";
import type { SlackActionEnv } from "../../src/slack/slack-edge.ts";
import { FakeGithub } from "./support/fake-github.ts";

const SIGNING_KEY = "test-slack-signing-secret";
const NOW = 1_800_000_000_000;
const USERS = JSON.stringify({ alice: "U0AAAAAAA", bob: "U0BBBBBBB", carol: "U0CCCCCCC" });
const RESPONSE_URL = "https://hooks.slack.com/actions/T0/1/test";

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare("DELETE FROM slack_actions")]);
});

/** 偽の GitHub と、偽の Slack（答えの URL）。ほかの送り先は呼ばれたら覚えて 404 */
class World {
  github = new FakeGithub({ 7: ["state:needs-help", "state:needs-answer", "state:working"] });
  replies: { text: string; response_type: string }[] = [];
  others: string[] = [];

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    promiseOf(() => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === RESPONSE_URL) {
        this.replies.push(JSON.parse(String(init?.body)));
        return new Response("ok");
      }
      if (url.startsWith("https://slack.com/")) {
        this.others.push(url);
        return new Response(null, { status: 404 });
      }
      return this.github.fetch(input, init);
    });
}

const slackEnv = (extra: Partial<SlackActionEnv> = {}, sent: unknown[] = []): SlackActionEnv =>
  ({
    ...env,
    DIRECTOR_MODE: "live",
    SLACK_SIGNING_SECRET: SIGNING_KEY,
    SLACK_BOT_TOKEN: "xoxb-test-not-a-real-token",
    SLACK_USERS: USERS,
    GITHUB_READ_TOKEN: "test-github-read-token",
    GITHUB_SYNC_QUEUE: {
      send: (body: unknown) => {
        sent.push(body);
        return Promise.resolve();
      },
    },
    ...extra,
  }) as unknown as SlackActionEnv;

/** 出さなくなる前の DM のボタンの押し（value は前の形のまま） */
const oldPress = (actionId: string, value: object) =>
  JSON.stringify({
    type: "block_actions",
    user: { id: "U0AAAAAAA" },
    actions: [{ action_id: actionId, value: JSON.stringify(value) }],
    response_url: RESPONSE_URL,
    channel: { id: "D0AAAAAAA" },
    container: { message_ts: "1.000100" },
    trigger_id: "1.2.abc",
  });

const continuePayload = () =>
  oldPress("factory-continue", { issue: 7, entry: "entry-7", wait: "help" });
const answerPayload = () =>
  oldPress("factory-answer", { issue: 7, entry: "entry-7", comment: 9001 });

/** 前に開いた「答える」の入力欄の送り */
const oldSubmission = () =>
  JSON.stringify({
    type: "view_submission",
    user: { id: "U0AAAAAAA" },
    view: {
      id: "V0AAAAAAA",
      callback_id: "factory-answer",
      private_metadata: JSON.stringify({
        issue: 7,
        entry: "entry-7",
        comment: 9001,
        responseUrl: RESPONSE_URL,
      }),
      state: { values: { "free:text": { text: { type: "plain_text_input", value: "答え" } } } },
    },
  });

async function hmacHex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function slackRequest(
  body: string,
  o: { secret?: string; timestamp?: number; signature?: string } = {},
): Promise<Request> {
  const ts = String(o.timestamp ?? NOW / 1000);
  const mac = await hmacHex(o.secret ?? SIGNING_KEY, `v0:${ts}:${body}`);
  return new Request("https://worker.example/slack", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": o.signature ?? `v0=${mac}`,
    },
    body,
  });
}

const form = (p: string) => `payload=${encodeURIComponent(p)}`;

async function press(world: World, p: string, extra: Partial<SlackActionEnv> = {}) {
  const sent: unknown[] = [];
  const response = await handleSlackRequest(await slackRequest(form(p)), slackEnv(extra, sent), {
    fetch: world.fetch,
    now: () => NOW,
    reject: rejectJson,
  });
  return { response, sent };
}

describe("受け口 POST /slack の署名", () => {
  it("SLACK_SIGNING_SECRET が無ければ、入り口（src/index.ts）で 401 になり、何も積まない", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      (await slackRequest(form(continuePayload()))) as Request<
        unknown,
        IncomingRequestCfProperties
      >,
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(401);
  });

  it("署名が合わない・時刻が 5 分より離れている・署名のヘッダが無い要求は 401。GitHub も Slack も呼ばない", async () => {
    const world = new World();
    const cases = [
      await slackRequest(form(continuePayload()), { secret: "other-secret" }),
      await slackRequest(form(continuePayload()), { timestamp: NOW / 1000 - 301 }),
      await slackRequest(form(continuePayload()), { timestamp: NOW / 1000 + 301 }),
      new Request("https://worker.example/slack", {
        method: "POST",
        body: form(continuePayload()),
      }),
    ];
    for (const request of cases) {
      const sent: unknown[] = [];
      const response = await handleSlackRequest(request, slackEnv({}, sent), {
        fetch: world.fetch,
        now: () => NOW,
        reject: rejectJson,
      });
      expect(response.status).toBe(401);
      expect(sent).toEqual([]);
    }
    const sent: unknown[] = [];
    const none = await handleSlackRequest(
      await slackRequest(form(continuePayload())),
      slackEnv({ SLACK_SIGNING_SECRET: "" }, sent),
      { fetch: world.fetch, now: () => NOW, reject: rejectJson },
    );
    expect(none.status).toBe(401);
    expect(sent).toEqual([]);
    expect(world.github.calls).toEqual([]);
    expect(world.replies).toEqual([]);
  });

  it("別のボタン・別の種類の押しは、200 で何もしない", async () => {
    const world = new World();
    const other = JSON.stringify({
      type: "block_actions",
      user: { id: "U0AAAAAAA" },
      actions: [{ action_id: "other", value: "x" }],
    });
    const { response, sent } = await press(world, other);
    expect(response.status).toBe(200);
    expect(sent).toEqual([]);
  });
});

describe("受け口 POST /slack の使わなくなったボタン", () => {
  const touchedNothing = async (world: World, sent: unknown[]) => {
    expect(sent).toEqual([]);
    expect(world.github.calls).toEqual([]);
    expect(world.github.writes).toEqual([]);
    expect(world.others).toEqual([]);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM slack_actions").first<{
      n: number;
    }>();
    expect(rows?.n).toBe(0);
  };

  it("古い「答えた・続ける」「答える」の押しは、GitHub・D1・キューに触れず、押した人にだけ使えないと知らせる", async () => {
    for (const p of [continuePayload(), answerPayload()]) {
      const world = new World();
      const { response, sent } = await press(world, p);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        response_type: "ephemeral",
        replace_original: false,
        text: RETIRED_TEXT,
      });
      expect(world.replies).toEqual([
        expect.objectContaining({ response_type: "ephemeral", text: RETIRED_TEXT }),
      ]);
      await touchedNothing(world, sent);
    }
  });

  it("古い入力欄の送りは、GitHub・D1・キューに触れず、入力欄を使えないという文に置き換える", async () => {
    const world = new World();
    const { response, sent } = await press(world, oldSubmission());
    expect(response.status).toBe(200);
    const answer = (await response.json()) as { response_action: string; view: unknown };
    expect(answer.response_action).toBe("update");
    expect(JSON.stringify(answer.view)).toContain(RETIRED_TEXT);
    expect(world.replies).toEqual([]);
    await touchedNothing(world, sent);
  });
});

let seq = 0;
/** GitHub への写しのキューの受け手（src/dispatch/github-sync.ts）に、伝言を 1 つの batch で渡す */
async function deliver(world: World, bodies: unknown[]) {
  const batch = createMessageBatch(
    GITHUB_SYNC_QUEUE_NAME,
    bodies.map((body) => ({ id: `sa-${++seq}`, timestamp: new Date(), body, attempts: 1 })),
  );
  const ctx = createExecutionContext();
  const workerEnv = slackEnv() as unknown as Env;
  const deps = { fetch: world.fetch, now: () => NOW };
  await handleGithubSyncBatch(batch, workerEnv, {
    ...deps,
    slackPress: (message) => Promise.resolve(handleSlackPress(message)),
  });
  return getQueueResult(batch, ctx);
}

describe("受け手: キューに残った古い押しの伝言", () => {
  it("「答えた・続ける」の押し・「答える」の送りは、GitHub に書かずに ack する（受け直さない）", async () => {
    const world = new World();
    const result = await deliver(world, [
      {
        kind: "slack-continue",
        issue: 7,
        entry: "entry-7",
        wait: "help",
        key: "entry-7:help",
        user: "U0AAAAAAA",
        responseUrl: RESPONSE_URL,
        channel: "D0AAAAAAA",
        ts: "1.000100",
      },
      {
        kind: "slack-answer",
        issue: 7,
        entry: "entry-7",
        comment: 9001,
        key: "answer:V0AAAAAAA",
        user: "U0AAAAAAA",
        login: "alice",
        responseUrl: RESPONSE_URL,
        answers: [{ number: null, choice: null, text: "答え" }],
        release: true,
      },
      // 形の崩れた古い伝言も、種類で見分けて捨てる
      { kind: "slack-continue" },
    ]);
    expect(result.explicitAcks).toHaveLength(3);
    expect(result.retryMessages).toEqual([]);
    expect(world.github.calls).toEqual([]);
    expect(world.github.writes).toEqual([]);
    expect(world.github.labelsOf(7)).toContain("state:needs-help");
    expect(world.replies).toEqual([]);
  });
});
