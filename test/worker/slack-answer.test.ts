/**
 * Slack の「答える」のボタン。受け口（POST /slack）→ 入力欄（views.open・views.update）→ 送り → GITHUB_SYNC_QUEUE → 受け手 →
 * 偽の GitHub。本物の Slack・GitHub は呼ばない。秘密の値・Slack の ID・ログイン名は、すべて作り物。
 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import { GITHUB_SYNC_QUEUE_NAME } from "../../src/dispatch/dispatch.ts";
import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import { rejectJson } from "../../src/ingest/rejection.ts";
import { questionMark } from "../../src/slack/core/questions.ts";
import { ANSWER_ACTION_ID } from "../../src/slack/core/slack-action.ts";
import { ANSWER_CALLBACK_ID, type SlackAnswer } from "../../src/slack/core/slack-answer.ts";
import { handleSlackPress, handleSlackRequest } from "../../src/slack/slack-action.ts";
import { SLACK_VIEWS_OPEN_URL, SLACK_VIEWS_UPDATE_URL } from "../../src/slack/slack-answer.ts";
import type { SlackActionEnv } from "../../src/slack/slack-edge.ts";
import { FakeGithub } from "./support/fake-github.ts";

const SECRET = "test-slack-signing-secret";
const NOW = 1_800_000_000_000;
const USERS = JSON.stringify({ alice: "U0AAAAAAA", bob: "U0BBBBBBB" });
const RESPONSE_URL = "https://hooks.slack.com/actions/T0/1/test";
const LONG = "長".repeat(80);

const QUESTIONS = [
  questionMark(1),
  "### 1. 置き場はどちらにしますか",
  "- 新しいファイル",
  `- ${LONG}`,
  "### 2. ほかに気をつけることは",
  "### 3. 案が多い問い",
  ...Array.from({ length: 11 }, (_, i) => `- 案 ${i + 1}`),
].join("\n");

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM slack_actions").run();
});

type View = { blocks: { type: string; block_id?: string }[]; private_metadata: string };

/** 偽の GitHub に、Issue の担当者を読む口と、偽の Slack（答えの URL・views.open・views.update）を足す */
class World {
  github = new FakeGithub({ 7: ["needs:answer", "status:in-progress"] });
  replies: { text: string }[] = [];
  opened: { trigger_id: string; view: View }[] = [];
  updated: { view_id: string; view: View }[] = [];

  constructor() {
    this.github.issueComments.set(99, { issue: 7, body: QUESTIONS });
  }

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    promiseOf(() => {
      const url = String(input instanceof Request ? input.url : input);
      const body = () => JSON.parse(String(init?.body));
      if (url === RESPONSE_URL) {
        this.replies.push(body());
        return new Response("ok");
      }
      if (url === SLACK_VIEWS_OPEN_URL) {
        this.opened.push(body());
        return Response.json({ ok: true, view: { id: "V0AAAAAAA", hash: "h1" } });
      }
      if (url === SLACK_VIEWS_UPDATE_URL) {
        this.updated.push(body());
        return Response.json({ ok: true, view: { id: "V0AAAAAAA", hash: "h2" } });
      }
      if (url.endsWith("/repos/test-owner/test-repo/issues/7")) {
        return Response.json({
          number: 7,
          title: "題",
          state: "open",
          user: { login: "dave" },
          assignees: [{ login: "Alice" }],
        });
      }
      return this.github.fetch(input, init);
    });

  get posted(): string[] {
    return this.github.comments.get(7) ?? [];
  }
}

const slackEnv = (sent: unknown[] = []): SlackActionEnv =>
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
  }) as unknown as SlackActionEnv;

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

async function post(world: World, payload: string) {
  const body = `payload=${encodeURIComponent(payload)}`;
  const ts = String(NOW / 1000);
  const request = new Request("https://worker.example/slack", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": `v0=${await hmacHex(SECRET, `v0:${ts}:${body}`)}`,
    },
    body,
  });
  const sent: unknown[] = [];
  const response = await handleSlackRequest(request, slackEnv(sent), {
    fetch: world.fetch,
    now: () => NOW,
    reject: rejectJson,
  });
  return { response, sent: sent as SlackAnswer[] };
}

const pressPayload = (user = "U0AAAAAAA", comment: number | null = 99) =>
  JSON.stringify({
    type: "block_actions",
    user: { id: user },
    actions: [
      {
        action_id: ANSWER_ACTION_ID,
        value: JSON.stringify({ issue: 7, entry: "entry-7", comment }),
      },
    ],
    trigger_id: "1.2.trigger",
    response_url: RESPONSE_URL,
  });

const inputIds = (view: View | undefined) =>
  (view?.blocks ?? []).filter((b) => b.type === "input").map((b) => b.block_id);

describe("受け口: 「答える」で入力欄を開く", () => {
  it("担当者の押しは、先に読み込み中の入力欄を開き、問いを読んで中身を入れる（選択肢のある問い・無い問い・多すぎる問い・長い選択肢）", async () => {
    const world = new World();
    const { response, sent } = await post(world, pressPayload());
    expect(response.status).toBe(200);
    expect(sent).toEqual([]);
    expect(world.opened).toHaveLength(1);
    expect(world.opened[0]?.trigger_id).toBe("1.2.trigger");
    expect(inputIds(world.opened[0]?.view)).toEqual([]);
    expect(world.updated).toHaveLength(1);
    expect(world.updated[0]?.view_id).toBe("V0AAAAAAA");
    expect(inputIds(world.updated[0]?.view)).toEqual([
      "q1:choice",
      "q1:text",
      "q2:text",
      "q3:text",
    ]);
    expect(JSON.stringify(world.updated[0]?.view)).not.toContain(LONG);
    expect(world.github.writes).toEqual([]);
  });

  it("comment_id が無い・問いのコメントが読めないときは、自由記述の欄 1 つだけ", async () => {
    for (const comment of [null, 404]) {
      const world = new World();
      await post(world, pressPayload("U0AAAAAAA", comment));
      expect(inputIds(world.updated[0]?.view)).toEqual(["free:text"]);
    }
  });

  it("担当者でも書き込みの権限のある人でもない人の押しは、入力欄を開かずに断る", async () => {
    const world = new World();
    const { response } = await post(world, pressPayload("U0BBBBBBB"));
    expect(await response.json()).toMatchObject({ response_type: "ephemeral" });
    expect(world.opened).toEqual([]);
  });
});

const submitPayload = (values: Record<string, Record<string, unknown>>, user = "U0AAAAAAA") =>
  JSON.stringify({
    type: "view_submission",
    user: { id: user },
    view: {
      id: "V0AAAAAAA",
      callback_id: ANSWER_CALLBACK_ID,
      private_metadata: JSON.stringify({
        issue: 7,
        entry: "entry-7",
        comment: 99,
        responseUrl: RESPONSE_URL,
      }),
      state: { values },
    },
  });

const radio = (value: string) => ({
  choice: { type: "radio_buttons", selected_option: { value } },
});
const text = (value: string | null) => ({ text: { type: "plain_text_input", value } });

describe("受け口: 入力欄の送り", () => {
  it("何も答えていない送りは、積まずに入力欄の誤りとして返す", async () => {
    const world = new World();
    const { response, sent } = await post(world, submitPayload({ "q1:text": text(null) }));
    expect(await response.json()).toEqual({
      response_action: "errors",
      errors: { "q1:text": expect.any(String) },
    });
    expect(sent).toEqual([]);
  });

  it("答えのある送りは、答えた人のログイン名と押しの鍵を付けて積み、200 で閉じる", async () => {
    const world = new World();
    const { response, sent } = await post(
      world,
      submitPayload({ "q1:choice": radio("1"), "q2:text": text("書いた") }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(sent).toEqual([
      {
        kind: "slack-answer",
        issue: 7,
        entry: "entry-7",
        comment: 99,
        key: "answer:V0AAAAAAA",
        user: "U0AAAAAAA",
        login: "alice",
        responseUrl: RESPONSE_URL,
        answers: [
          { number: 1, choice: 1, text: null },
          { number: 2, choice: null, text: "書いた" },
        ],
      },
    ]);
  });
});

type Director = { isHumanEntry(issue: number, id: string): Promise<boolean> };
const current: Director = { isHumanEntry: () => Promise.resolve(true) };

let seq = 0;
async function deliver(world: World, bodies: SlackAnswer[], director: Director = current) {
  const batch = createMessageBatch(
    GITHUB_SYNC_QUEUE_NAME,
    bodies.map((body) => ({ id: `ans-${++seq}`, timestamp: new Date(), body, attempts: 1 })),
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

const item = (answers: SlackAnswer["answers"]): SlackAnswer => ({
  kind: "slack-answer",
  issue: 7,
  entry: "entry-7",
  comment: 99,
  key: "answer:V0AAAAAAA",
  user: "U0AAAAAAA",
  login: "alice",
  responseUrl: RESPONSE_URL,
  answers,
});

describe("受け手: 答えを Issue のコメントに書く", () => {
  it("選択肢だけ・自由記述だけの答えが、問いの番号と切る前の選択肢の文と一緒に入り、needs:answer は外れない", async () => {
    const world = new World();
    const result = await deliver(world, [
      item([
        { number: 1, choice: 1, text: null },
        { number: 2, choice: null, text: "書いただけ" },
      ]),
    ]);
    expect(result.explicitAcks).toHaveLength(1);
    expect(world.posted).toHaveLength(1);
    const [body] = world.posted;
    expect(body).toContain("alice が Slack で答えました。");
    expect(body).toContain(`### 1.\n選んだもの: ${LONG}`);
    expect(body).toContain("### 2.\n> 書いただけ");
    expect(body).toContain("<!-- routines-metrics:slack-answer key=answer:V0AAAAAAA -->");
    expect(world.github.labelsOf(7)).toContain("needs:answer");
    expect(world.github.writes.filter((w) => w.method === "DELETE")).toEqual([]);
    expect(world.replies).toEqual([expect.objectContaining({ response_type: "ephemeral" })]);
  });

  it("選んだうえで書いた答えは、選択肢と書いた文の両方が入る", async () => {
    const world = new World();
    await deliver(world, [item([{ number: 1, choice: 0, text: "理由" }])]);
    expect(world.posted[0]).toContain("### 1.\n選んだもの: 新しいファイル\n\n> 理由");
  });

  it("同じ送りが 2 回届いても（同じ batch でも、後の batch でも）、コメントは 1 つ", async () => {
    const world = new World();
    const one = item([{ number: 2, choice: null, text: "一度だけ" }]);
    await deliver(world, [one, one]);
    await deliver(world, [one]);
    expect(world.posted).toHaveLength(1);
  });

  it("人の番を出た後の古い DM からの送りでは、何も書かず、押した人にだけ知らせる", async () => {
    const world = new World();
    const left: Director = { isHumanEntry: () => Promise.resolve(false) };
    const result = await deliver(world, [item([{ number: 2, choice: null, text: "遅い" }])], left);
    expect(result.explicitAcks).toHaveLength(1);
    expect(world.github.writes).toEqual([]);
    expect(world.replies).toEqual([expect.objectContaining({ response_type: "ephemeral" })]);
  });

  it("書けずに受け直すときは鍵を戻し、次の受けで書ける", async () => {
    const world = new World();
    world.github.failNext = { count: 1, status: 502 };
    const one = item([{ number: 2, choice: null, text: "もう一度" }]);
    const first = await deliver(world, [one]);
    expect(first.retryMessages).toHaveLength(1);
    expect(world.posted).toEqual([]);
    await deliver(world, [one]);
    expect(world.posted).toHaveLength(1);
  });
});
