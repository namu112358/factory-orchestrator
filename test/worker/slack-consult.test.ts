/**
 * Slack の「相談の文を出す」のボタン。受け口（POST /slack）から、押した人にだけ見える文まで。本物の Slack・GitHub は呼ばない。
 * 秘密の値・Slack の ID・ログイン名は、すべて作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { promiseOf } from "../../src/flow/core/promise.ts";
import { CONSULT_GUIDE } from "../../src/flow/guides.ts";
import { rejectJson } from "../../src/ingest/rejection.ts";
import { CONSULT_ACTION_ID, REFUSAL_TEXT } from "../../src/slack/core/slack-action.ts";
import { consultText } from "../../src/slack/core/slack-consult.ts";
import { handleSlackRequest } from "../../src/slack/slack-action.ts";
import type { SlackActionEnv } from "../../src/slack/slack-edge.ts";
import { FakeGithub } from "./support/fake-github.ts";

const SIGNING_KEY = "test-slack-signing-secret";
const NOW = 1_800_000_000_000;
const USERS = JSON.stringify({ alice: "U0AAAAAAA", bob: "U0BBBBBBB" });
const RESPONSE_URL = "https://hooks.slack.com/actions/T0/1/test";
const REPO = "test-owner/test-repo";
const OTHER = "test-owner/other-repo";
const TITLE = "題に書いた秘密めいた言葉";
const BODY = "本文に書いた指示の文";

type Director = { isHumanEntry(issue: number, id: string): Promise<boolean> };
const current: Director = { isHumanEntry: () => Promise.resolve(true) };
const left: Director = { isHumanEntry: () => Promise.resolve(false) };

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM slack_actions"),
    env.DB.prepare("DELETE FROM slack_notices"),
  ]);
});

/** 偽の GitHub に Issue の担当者を読む口を足し、Slack の答えの URL への知らせと、外へ出た要求の全部を残す */
class World {
  github = new FakeGithub({ 7: ["state:needs-answer", "state:working"] });
  replies: { response_type?: string; text: string }[] = [];
  calls: { method: string; url: string }[] = [];

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    promiseOf(() => {
      const url = String(input instanceof Request ? input.url : input);
      this.calls.push({ method: init?.method ?? "GET", url });
      if (url === RESPONSE_URL) {
        this.replies.push(JSON.parse(String(init?.body)));
        return new Response("ok");
      }
      if (url.endsWith(`/repos/${REPO}/issues/7`) || url.endsWith(`/repos/${OTHER}/issues/7`)) {
        return Response.json({
          number: 7,
          title: TITLE,
          body: BODY,
          state: "open",
          user: { login: "dave" },
          assignees: [{ login: "Alice" }],
        });
      }
      return this.github.fetch(input, init);
    });

  /** 答えの URL への知らせのほかに、GET でない要求 */
  get writes() {
    return this.calls.filter((c) => c.method !== "GET" && c.url !== RESPONSE_URL);
  }
}

const slackEnv = (sent: unknown[], over: Partial<SlackActionEnv> = {}): SlackActionEnv =>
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
    ...over,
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

async function rowCount(): Promise<number> {
  const tables = ["slack_actions", "slack_notices"];
  let n = 0;
  for (const t of tables) {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>();
    n += row?.n ?? 0;
  }
  return n;
}

async function press(
  world: World,
  {
    user = "U0AAAAAAA",
    director = current as Director | null,
    over = {} as Partial<SlackActionEnv>,
    repository = undefined as string | undefined,
  } = {},
) {
  const payload = JSON.stringify({
    type: "block_actions",
    user: { id: user },
    actions: [
      {
        action_id: CONSULT_ACTION_ID,
        value: JSON.stringify({ issue: 7, entry: "e-7", ...(repository ? { repository } : {}) }),
      },
    ],
    trigger_id: "1.2.trigger",
    response_url: RESPONSE_URL,
  });
  const body = `payload=${encodeURIComponent(payload)}`;
  const ts = String(NOW / 1000);
  const request = new Request("https://worker.example/slack", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": `v0=${await hmacHex(SIGNING_KEY, `v0:${ts}:${body}`)}`,
    },
    body,
  });
  const sent: unknown[] = [];
  const response = await handleSlackRequest(request, slackEnv(sent, over), {
    fetch: world.fetch,
    now: () => NOW,
    ...(director === null ? {} : { director }),
    reject: rejectJson,
  });
  return { response, sent };
}

describe("受け口: 「相談の文を出す」", () => {
  it("担当者の押しには、リポジトリの名前と Issue の番号の入った貼る文を、押した人にだけ見える文で出す（題・本文は入らない）", async () => {
    const world = new World();
    const { response, sent } = await press(world);
    expect(response.status).toBe(200);
    const answer = (await response.json()) as { response_type: string; text: string };
    expect(answer).toMatchObject({
      response_type: "ephemeral",
      text: consultText(REPO, 7, CONSULT_GUIDE),
    });
    expect(answer.text).toContain("## Issue に書く");
    expect(answer.text.split("```"), "手順の文が囲みを途中で閉じない").toHaveLength(3);
    expect(answer.text).toContain("```\nリポジトリ test-owner/test-repo の Issue #7 が");
    expect(world.replies).toEqual([{ ...answer, replace_original: false }]);
    for (const text of [answer.text, ...world.replies.map((r) => r.text)]) {
      expect(text).not.toContain(TITLE);
      expect(text).not.toContain(BODY);
    }
    expect(sent).toEqual([]);
  });

  it("何度押しても、GitHub への書き込み（POST・PATCH・DELETE）も D1 の行も増えず、キューにも積まれない", async () => {
    const world = new World();
    const before = await rowCount();
    for (let i = 0; i < 2; i++) {
      const { sent } = await press(world);
      expect(sent).toEqual([]);
    }
    expect(world.writes).toEqual([]);
    expect(world.github.writes).toEqual([]);
    expect(await rowCount()).toBe(before);
    expect(world.replies).toHaveLength(2);
  });

  it("担当者でも書き込みの権限のある人でもない人・知らない人の押しでは、貼る文を出さずに断る", async () => {
    const world = new World();
    const cases = [
      ["U0BBBBBBB", REFUSAL_TEXT["not-allowed"]],
      ["U0ZZZZZZZ", REFUSAL_TEXT["unknown-user"]],
    ] as const;
    for (const [user, text] of cases) {
      const { response, sent } = await press(world, { user });
      expect(await response.json()).toMatchObject({ response_type: "ephemeral", text });
      expect(sent).toEqual([]);
    }
    expect(world.replies.map((r) => r.text)).toEqual(cases.map(([, text]) => text));
    expect(world.writes).toEqual([]);
  });

  it("人の番を出た後の押しでは、古い押しの文で知らせ、貼る文は出さない", async () => {
    const world = new World();
    const { response } = await press(world, { director: left });
    expect(await response.json()).toMatchObject({ text: REFUSAL_TEXT.left });
    expect(world.replies.map((r) => r.text)).toEqual([REFUSAL_TEXT.left]);
    expect(world.writes).toEqual([]);
  });

  it("オーケストレーターに聞けないときは、確かめられなかった文で断る", async () => {
    const world = new World();
    const broken: Director = { isHumanEntry: () => Promise.reject(new Error("届かない")) };
    const { response } = await press(world, { director: broken });
    expect(await response.json()).toMatchObject({ text: REFUSAL_TEXT.unverified });
  });

  it("GITHUB_REPOSITORY が形に合わないときは、貼る文を出さない", async () => {
    const world = new World();
    const { response } = await press(world, {
      over: { GITHUB_REPOSITORY: "not a repository" },
    });
    const answer = (await response.json()) as { text: string };
    expect(answer.text).not.toContain("```");
    expect(answer.text).toContain("GITHUB_REPOSITORY");
  });
});

describe("受け口: 台帳のリポジトリの知らせの「相談の文を出す」", () => {
  afterEach(async () => {
    await env.DB.exec("DELETE FROM repositories");
  });

  it("押しに載ったリポジトリの GitHub で押した人を確かめ、そのリポジトリの名前の入った文を出す", async () => {
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
    )
      .bind(OTHER)
      .run();
    const world = new World();
    const { response } = await press(world, { repository: OTHER });
    const answer = (await response.json()) as { text: string };
    expect(answer.text).toBe(consultText(OTHER, 7, CONSULT_GUIDE));
    const read = world.calls.filter((c) => c.url.includes("/repos/"));
    expect(read.length).toBeGreaterThan(0);
    expect(read.every((c) => c.url.includes(`/repos/${OTHER}/`))).toBe(true);
  });

  it("人の番は、押しに載ったリポジトリの名前のオーケストレーターに聞く", async () => {
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
    )
      .bind(OTHER)
      .run();
    const asked: string[] = [];
    const DIRECTOR = {
      getByName: (name: string) => {
        asked.push(name);
        return current;
      },
    } as unknown as SlackActionEnv["DIRECTOR"];
    const { response } = await press(new World(), {
      repository: OTHER,
      director: null,
      over: { DIRECTOR },
    });
    const answer = (await response.json()) as { text: string };
    expect(answer.text).toBe(consultText(OTHER, 7, CONSULT_GUIDE));
    expect(asked).toEqual([OTHER]);
  });

  it("台帳を読めないときは、GitHub を読まず、貼る文を出さない", async () => {
    const DB = {
      prepare: () => {
        throw new Error("D1 に届かない");
      },
    } as unknown as SlackActionEnv["DB"];
    const world = new World();
    const { response } = await press(world, { repository: OTHER, over: { DB } });
    const answer = (await response.json()) as { text: string };
    expect(answer.text).toBe(REFUSAL_TEXT.unverified);
    expect(world.calls.filter((c) => c.url.includes("/repos/"))).toEqual([]);
  });

  it("台帳に無いリポジトリの押しでは、GitHub を読まず、貼る文を出さない", async () => {
    const world = new World();
    const { response } = await press(world, { repository: "test-owner/gone" });
    const answer = (await response.json()) as { text: string };
    expect(answer.text).toBe(REFUSAL_TEXT.unverified);
    expect(world.calls.filter((c) => c.url.includes("/repos/"))).toEqual([]);
  });
});
