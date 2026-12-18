/**
 * Slack の「答えた・続ける」のボタン。受け口（POST /slack）→ GITHUB_SYNC_QUEUE → 受け手 → 偽の GitHub・偽の Slack。
 * 本物の Slack・GitHub は呼ばない。秘密の値・Slack の ID・ログイン名は、すべて作り物。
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
import {
  CONTINUE_ACTION_ID,
  continueValue,
  type SlackContinue,
} from "../../src/slack/core/slack-action.ts";
import {
  handleSlackPress,
  handleSlackRequest,
  SLACK_UPDATE_URL,
} from "../../src/slack/slack-action.ts";
import type { SlackActionEnv } from "../../src/slack/slack-edge.ts";
import { FakeGithub } from "./support/fake-github.ts";

const SECRET = "test-slack-signing-secret";
const NOW = 1_800_000_000_000;
const USERS = JSON.stringify({ alice: "U0AAAAAAA", bob: "U0BBBBBBB", carol: "U0CCCCCCC" });
const RESPONSE_URL = "https://hooks.slack.com/actions/T0/1/test";
const REPO = "test-owner/test-repo";

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM slack_actions"),
    env.DB.prepare("DELETE FROM slack_notices"),
  ]);
});

/** 偽の GitHub（ラベル・権限）に、Issue の担当者を読む口と、偽の Slack（答えの URL・chat.update）を足す */
class World {
  github = new FakeGithub({ 7: ["needs:help", "needs:answer", "status:in-progress"] });
  issues = new Map<number, { assignees: string[]; author: string }>([
    [7, { assignees: ["Alice"], author: "dave" }],
  ]);
  replies: { text: string; response_type: string }[] = [];
  updates: { channel: string; ts: string; text: string; blocks: unknown[] }[] = [];

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    promiseOf(() => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === RESPONSE_URL) {
        this.replies.push(JSON.parse(String(init?.body)));
        return new Response("ok");
      }
      if (url === SLACK_UPDATE_URL) {
        this.updates.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      }
      const m = /\/repos\/test-owner\/test-repo\/issues\/(\d+)$/u.exec(url);
      const people = m ? this.issues.get(Number(m[1])) : undefined;
      if (m && (init?.method ?? "GET") === "GET" && people) {
        return Response.json({
          number: Number(m[1]),
          title: "題",
          state: "open",
          user: { login: people.author },
          assignees: people.assignees.map((login) => ({ login })),
        });
      }
      return this.github.fetch(input, init);
    });

  get deletes() {
    return this.github.writes.filter((w) => w.method === "DELETE");
  }
}

const slackEnv = (extra: Partial<SlackActionEnv> = {}, sent: unknown[] = []): SlackActionEnv =>
  ({
    ...env,
    DIRECTOR_MODE: "live",
    SLACK_SIGNING_SECRET: SECRET,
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

const VALUE = { issue: 7, entry: "entry-7", wait: "help" } as const;

const payload = (user = "U0AAAAAAA", value: object = VALUE) =>
  JSON.stringify({
    type: "block_actions",
    user: { id: user },
    actions: [{ action_id: CONTINUE_ACTION_ID, value: continueValue(value as typeof VALUE) }],
    response_url: RESPONSE_URL,
    channel: { id: "D0AAAAAAA" },
    container: { message_ts: "1.000100" },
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
  const mac = await hmacHex(o.secret ?? SECRET, `v0:${ts}:${body}`);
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
  return { response, sent: sent as SlackContinue[] };
}

describe("受け口 POST /slack の署名", () => {
  it("SLACK_SIGNING_SECRET が無ければ、入り口（src/index.ts）で 401 になり、何も積まない", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      (await slackRequest(form(payload()))) as Request<unknown, IncomingRequestCfProperties>,
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(401);
  });

  it("署名が合わない・時刻が 5 分より離れている・署名のヘッダが無い要求は 401。GitHub も Slack も呼ばない", async () => {
    const world = new World();
    const cases = [
      await slackRequest(form(payload()), { secret: "other-secret" }),
      await slackRequest(form(payload()), { timestamp: NOW / 1000 - 301 }),
      await slackRequest(form(payload()), { timestamp: NOW / 1000 + 301 }),
      new Request("https://worker.example/slack", { method: "POST", body: form(payload()) }),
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
      await slackRequest(form(payload())),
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

describe("受け口 POST /slack の押した人の確かめ", () => {
  it("担当者の押しは、Issue・入りの id・理由・押しの鍵・channel・ts・押した人・response_url を積んで 200", async () => {
    const world = new World();
    const { response, sent } = await press(world, payload("U0AAAAAAA"));
    expect(response.status).toBe(200);
    expect(sent).toEqual([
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
    ]);
    expect(world.github.writes).toEqual([]);
  });

  it("担当者がいなければ作った人が押せる。担当者でなくても書き込みの権限のある人は押せる", async () => {
    const world = new World();
    world.issues.set(7, { assignees: [], author: "Bob" });
    expect((await press(world, payload("U0BBBBBBB"))).sent).toHaveLength(1);
    world.github.permissions.set("carol", "write");
    expect((await press(world, payload("U0CCCCCCC"))).sent).toHaveLength(1);
  });

  it("担当者でも書き込みの権限のある人でもない人・SLACK_USERS に無い人は、何も積まず書かず、ephemeral で断る", async () => {
    const world = new World();
    for (const user of ["U0BBBBBBB", "U0ZZZZZZZ"]) {
      const { response, sent } = await press(world, payload(user));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ response_type: "ephemeral" });
      expect(sent).toEqual([]);
    }
    expect(world.replies).toHaveLength(2);
    expect(world.replies.every((r) => r.response_type === "ephemeral")).toBe(true);
    expect(world.github.writes).toEqual([]);
  });
});

type Director = { isHumanEntry(issue: number, id: string): Promise<boolean> };

const current: Director = { isHumanEntry: () => Promise.resolve(true) };

let seq = 0;
/** GitHub への写しのキューの受け手（src/dispatch/github-sync.ts）に、押しを 1 つの batch で渡す */
async function deliver(
  world: World,
  bodies: SlackContinue[],
  director: Director = current,
  attempts = 1,
) {
  const batch = createMessageBatch(
    GITHUB_SYNC_QUEUE_NAME,
    bodies.map((body) => ({ id: `sa-${++seq}`, timestamp: new Date(), body, attempts })),
  );
  const ctx = createExecutionContext();
  const workerEnv = slackEnv() as unknown as Env;
  const deps = { fetch: world.fetch, now: () => NOW };
  await handleGithubSyncBatch(batch, workerEnv, {
    ...deps,
    slackPress: (message) => handleSlackPress(message, workerEnv, { ...deps, director }),
  });
  return getQueueResult(batch, ctx);
}

const item = (over: Partial<SlackContinue> = {}): SlackContinue => ({
  kind: "slack-continue",
  issue: 7,
  entry: "entry-7",
  wait: "help",
  key: "entry-7:help",
  user: "U0AAAAAAA",
  responseUrl: RESPONSE_URL,
  channel: "D0AAAAAAA",
  ts: "1.000100",
  ...over,
});

const keys = async () =>
  (await env.DB.prepare("SELECT key FROM slack_actions ORDER BY key").all<{ key: string }>())
    .results;

async function sentDm(channel: string, ts: string) {
  await env.DB.prepare(
    `INSERT INTO slack_notices (repository, id, kind, issue, result, attempts, at, channel, ts)
     VALUES (?, 'entry-7:U0AAAAAAA', 'dm', 7, 'sent', 1, ?, ?, ?)`,
  )
    .bind(REPO, NOW, channel, ts)
    .run();
}

describe("受け手: 「答えた・続ける」でラベルを外す", () => {
  it("理由に合う needs:help だけが外れ、ほかのラベルは残る", async () => {
    const world = new World();
    const result = await deliver(world, [item()]);
    expect(result.explicitAcks).toHaveLength(1);
    expect(world.deletes).toEqual([
      { method: "DELETE", path: `/repos/${REPO}/issues/7/labels/needs:help` },
    ]);
    expect(world.github.labelsOf(7)).toEqual(["needs:answer", "status:in-progress"]);
    await deliver(world, [item({ wait: "answer", key: "entry-7:answer" })]);
    expect(world.github.labelsOf(7)).toEqual(["status:in-progress"]);
  });

  it("人の番を出た後の古い DM の押しでは、ラベルを書かず、押した人にだけ知らせる", async () => {
    const world = new World();
    const left: Director = { isHumanEntry: () => Promise.resolve(false) };
    const result = await deliver(world, [item()], left);
    expect(result.explicitAcks).toHaveLength(1);
    expect(world.github.writes).toEqual([]);
    expect(world.replies).toEqual([expect.objectContaining({ response_type: "ephemeral" })]);
    expect(world.updates).toEqual([]);
  });

  it("同じ押しが 2 回届いても（同じ batch でも、後の batch でも）、外すのは 1 回", async () => {
    const world = new World();
    await deliver(world, [item(), item()]);
    await deliver(world, [item()]);
    expect(world.deletes).toHaveLength(1);
    expect(await keys()).toEqual([{ key: "entry-7:help" }]);
  });

  it("外せずに受け直すときは鍵を戻し、次の受けで外せる", async () => {
    const world = new World();
    world.github.failNext = { count: 1, status: 502 };
    const first = await deliver(world, [item()]);
    expect(first.retryMessages).toHaveLength(1);
    expect(await keys()).toEqual([]);
    expect(world.github.labelsOf(7)).toContain("needs:help");
    const second = await deliver(world, [item()], current, 2);
    expect(second.explicitAcks).toHaveLength(1);
    expect(world.github.labelsOf(7)).not.toContain("needs:help");
    expect(await keys()).toEqual([{ key: "entry-7:help" }]);
  });

  it("あきらめるとき（やり直しても無駄な誤り）も鍵を戻す", async () => {
    const world = new World();
    world.github.failNext = { count: 1, status: 422 };
    const result = await deliver(world, [item()]);
    expect(result.explicitAcks).toHaveLength(1);
    expect(await keys()).toEqual([]);
  });

  it("書いた後、channel・ts のある行では元の DM をボタンの無い文に書き換える", async () => {
    const world = new World();
    await sentDm("D0AAAAAAA", "1.000100");
    await deliver(world, [item()]);
    expect(world.updates).toEqual([
      {
        channel: "D0AAAAAAA",
        ts: "1.000100",
        text: expect.stringContaining("<@U0AAAAAAA>"),
        blocks: [{ type: "section", text: { type: "mrkdwn", text: expect.any(String) } }],
      },
    ]);
  });

  it("channel・ts が残っていない DM（前からある DM）は書き換えない", async () => {
    const world = new World();
    await env.DB.prepare(
      `INSERT INTO slack_notices (repository, id, kind, issue, result, attempts, at)
       VALUES (?, 'entry-7:U0AAAAAAA', 'dm', 7, 'sent', 1, ?)`,
    )
      .bind(REPO, NOW)
      .run();
    await deliver(world, [item()]);
    expect(world.github.labelsOf(7)).not.toContain("needs:help");
    expect(world.updates).toEqual([]);
  });

  it("chat.update が失敗しても、外したラベルは戻さない", async () => {
    const world = new World();
    await sentDm("D0AAAAAAA", "1.000100");
    const fetch = world.fetch;
    world.fetch = (input, init) =>
      String(input) === SLACK_UPDATE_URL
        ? Promise.resolve(Response.json({ ok: false, error: "message_not_found" }))
        : fetch(input, init);
    const result = await deliver(world, [item()]);
    expect(result.explicitAcks).toHaveLength(1);
    expect(world.github.labelsOf(7)).not.toContain("needs:help");
    expect(world.github.writes.filter((w) => w.method === "POST")).toEqual([]);
  });
});
