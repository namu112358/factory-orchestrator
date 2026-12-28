/**
 * 管理画面での Slack の宛先の登録とテスト送信（src/console/slack-targets-api.ts）。本体の Worker の入り口まで通す。Slack は偽物
 */
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  changeSlackChannel,
  changeSlackUser,
  listSlackChannels,
  listSlackUsers,
  testSlack,
} from "../../src/console/slack-targets-api.ts";
import {
  forgetStoredConnections,
  withStoredConnections,
} from "../../src/dispatch/stored-connections.ts";
import app from "../../src/index.ts";
import { SLACK_POST_URL } from "../../src/slack/slack.ts";
import { newKey } from "./support/stored-port.ts";

const consoleEnv = { DB: env.DB, CONSOLE_ADMINS: "boss" };
const person = (login: string) => ({
  login,
  accounts: ["acme"],
  view: "view",
  sub: "access-user",
  exp: Date.now() + 600_000,
});
const BOSS = person("Boss");
const DEV = person("Dev-A");
const LEAD = person("lead");

let key: Awaited<ReturnType<typeof newKey>>;
let posted: { channel: string; text: string; token: string | null }[] = [];
let answer: object = { ok: true, channel: "D1", ts: "1.1" };
let mode = "shadow";

beforeAll(async () => {
  key = await newKey();
});

const seen = (id: string, admin: string[]) =>
  env.DB.prepare(
    `INSERT INTO console_views (id, account, repositories, admin_repositories, expires_at)
     VALUES (?, 'acme', '["acme/app","acme/web"]', ?, ?)`,
  )
    .bind(id, JSON.stringify(admin), Date.now() + 600_000)
    .run();

beforeEach(async () => {
  posted = [];
  answer = { ok: true, channel: "D1", ts: "1.1" };
  mode = "shadow";
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO fire_port_keys (account, key_id, public_jwk, updated_at) VALUES ('acme', ?, ?, 0)",
    ).bind(key.keyId, key.publicJwk),
    env.DB.prepare(
      "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, 0)",
    ).bind(JSON.stringify({ url: "https://worker.example", slack_users: { boss: "U0BOSS00" } })),
    ...["Acme/app", "Acme/web"].map((name) =>
      env.DB.prepare(
        "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'shadow', ?, 0)",
      ).bind(name, JSON.stringify({ MERGE_MODE: "hitl" })),
    ),
  ]);
  await seen("view", []);
  await seen("lead", ["acme/app"]);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== SLACK_POST_URL) return Response.json({}, { status: 404 });
    const { channel, text } = await request.json<{ channel: string; text: string }>();
    posted.push({ channel, text, token: request.headers.get("authorization") });
    return Response.json(answer);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  forgetStoredConnections();
  for (const table of [
    "slack_users",
    "connection_tests",
    "fire_port_keys",
    "worker_status",
    "console_views",
    "repositories",
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
});

const workerEnv = (over: object = {}) =>
  ({
    ...env,
    FIRE_PORTS_PRIVATE_KEY: key.privateJwk,
    SLACK_BOT_TOKEN: "xoxb-from-env",
    GITHUB_REPOSITORY: "",
    DIRECTOR_MODE: mode,
    ...over,
  }) as unknown as Env;

const calls: string[] = [];
const toWorker =
  (over: object = {}): typeof fetch =>
  (input, init) => {
    const request = new Request<unknown, IncomingRequestCfProperties>(input as string, init as {});
    calls.push(request.url);
    return Promise.resolve(app.fetch(request, workerEnv(over), createExecutionContext()));
  };

const setUser = (who: typeof BOSS, login: string, id: string | null) =>
  changeSlackUser(consoleEnv, who, "acme", { body: { login, slack_id: id }, now: 1 });
const setChannel = (
  who: typeof BOSS,
  channel: string | null,
  shown: string | null,
  repository = "acme/app",
) => changeSlackChannel(consoleEnv, who, "acme", { body: { repository, channel, shown }, now: 1 });
const tryIt = (who: typeof BOSS, repository: string | null, over = {}) =>
  testSlack(consoleEnv, who, "acme", {
    body: { repository },
    now: Date.now(),
    fetch: toWorker(over),
  });

const lead = { ...LEAD, view: "lead" };

describe("DM の宛先", () => {
  it("自分の分はだれでも、ほかの人の分は、リポジトリの Admin か管理する人だけが変え、見られる", async () => {
    expect((await setUser(DEV, "dev-a", "U0AAAAAAA")).status).toBe(200);
    expect((await setUser(DEV, "lead", "U0BBBBBBB")).status).toBe(403);
    expect((await setUser(lead, "someone", "U0CCCCCCC")).status).toBe(200);
    expect((await setUser(BOSS, "Boss", "U0DDDDDDD")).status).toBe(200);
    const mine = await listSlackUsers(consoleEnv, DEV, "acme");
    expect(mine.body).toMatchObject({ login: "dev-a", admin: false, users: [{ login: "dev-a" }] });
    const all = await listSlackUsers(consoleEnv, BOSS, "acme");
    expect(all.body).toMatchObject({
      admin: true,
      users: [{ login: "boss" }, { login: "dev-a" }, { login: "someone", updated_by: "lead" }],
    });
  });

  it("形の合わない値と、ほかの人の ID は断る", async () => {
    await setUser(BOSS, "lead", "U0AAAAAAA");
    expect((await setUser(DEV, "dev-a", "U0AAAAAAA")).status).toBe(409);
    expect((await setUser(DEV, "dev-a", "@dev")).status).toBe(400);
    expect((await setUser(BOSS, "not a login", "U0BBBBBBB")).status).toBe(400);
  });

  it("環境の値にあるほかの人の ID は、管理する人だけが付け替えられる。環境の値の様子が無い間は、管理しない人は登録できない", async () => {
    expect((await setUser(DEV, "dev-a", "U0BOSS00")).status).toBe(409);
    expect((await setUser(BOSS, "boss-renamed", "U0BOSS00")).status).toBe(200);
    await env.DB.exec("DELETE FROM worker_status");
    expect((await setUser(DEV, "dev-a", "U0AAAAAAA")).status).toBe(409);
    expect((await setUser(DEV, "dev-a", null)).status).toBe(200);
  });

  it("環境の値の対応のうち、登録の無い人の分も出す", async () => {
    await setUser(DEV, "dev-a", "U0AAAAAAA");
    const placed = [{ login: "boss", slack_id: "U0BOSS00" }];
    expect((await listSlackUsers(consoleEnv, BOSS, "acme")).body).toMatchObject({ placed });
    expect((await listSlackUsers(consoleEnv, DEV, "acme")).body).toMatchObject({ placed: [] });
  });

  it("環境の値に形の合わない組があり、登録が無ければ、使っているとは出さない", async () => {
    await env.DB.prepare(
      "UPDATE worker_status SET facts = json_set(facts, '$.slack_users_broken', json('true'))",
    ).run();
    const before = await listSlackUsers(consoleEnv, BOSS, "acme");
    expect(before.body).toMatchObject({ broken: true, placed: [] });
    await setUser(DEV, "dev-a", "U0AAAAAAA");
    const after = await listSlackUsers(consoleEnv, BOSS, "acme");
    expect(after.body).toMatchObject({ broken: false, placed: [{ login: "boss" }] });
  });

  const usersAt = async (now: number, users: string) => {
    const got = await withStoredConnections(workerEnv({ SLACK_USERS: users }), { now });
    return JSON.parse((got as { SLACK_USERS?: string }).SLACK_USERS ?? "null") as unknown;
  };

  it("本体の Worker は、環境の値の対応に重ね、同じ人か同じ ID なら登録を使う。消すと環境の値に戻る", async () => {
    const placed = { "Dev-A": "U0OLDOLD", lead: "U0LEAD00", "old-boss": "U0BOSS00", bad: "@x" };
    const text = JSON.stringify(placed);
    await setUser(DEV, "dev-a", "U0NEWNEW");
    await setUser(BOSS, "boss", "U0BOSS00");
    const merged = { "dev-a": "U0NEWNEW", lead: "U0LEAD00", boss: "U0BOSS00" };
    expect(await usersAt(0, text)).toEqual(merged);
    await setUser(DEV, "dev-a", null);
    await setUser(BOSS, "boss", null);
    expect(await usersAt(60_000, text)).toEqual(placed);
  });

  it("環境の値が JSON として読めなくても、登録した人には送れる", async () => {
    await setUser(DEV, "dev-a", "U0NEWNEW");
    expect(await usersAt(0, "{broken")).toEqual({ "dev-a": "U0NEWNEW" });
  });
});

describe("まとめのチャンネル", () => {
  it("管理する人だけがリポジトリごとに変え、消すと設定が無くなる。ほかの設定は残る", async () => {
    expect((await setChannel(DEV, "C0AAAAAAA", null)).status).toBe(403);
    expect((await setChannel(lead, "C0AAAAAAA", null, "acme/web")).status).toBe(403);
    expect((await setChannel(lead, "C0AAAAAAA", null)).status).toBe(200);
    expect((await listSlackChannels(consoleEnv, lead, "acme")).body).toEqual({
      repositories: [
        { repository: "Acme/app", admin: true, channel: "C0AAAAAAA" },
        { repository: "Acme/web", admin: false, channel: null },
      ],
    });
    expect((await setChannel(BOSS, "C0BBBBBBB", null)).status).toBe(409);
    expect((await setChannel(BOSS, "#general", "C0AAAAAAA")).status).toBe(400);
    expect((await setChannel(BOSS, null, "C0AAAAAAA")).status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT settings FROM repositories WHERE repository = 'Acme/app'",
    ).first<{ settings: string }>();
    expect(JSON.parse(row?.settings ?? "")).toEqual({ MERGE_MODE: "hitl" });
  });
});

describe("テスト送信", () => {
  it("自分に、影の間も 1 通だけ送る。同じ頼みは 2 度受けない", async () => {
    await setUser(DEV, "dev-a", "U0AAAAAAA");
    expect(await tryIt(DEV, null)).toEqual({ status: 200, body: { sent: true } });
    expect(posted).toMatchObject([{ channel: "U0AAAAAAA", token: "Bearer xoxb-from-env" }]);
    expect(calls.at(-1)).toBe("https://worker.example/slack-test");
    const row = await env.DB.prepare("SELECT id FROM connection_tests").first<{ id: string }>();
    const again = await toWorker()("https://worker.example/slack-test", {
      method: "POST",
      body: JSON.stringify({ id: row?.id }),
    });
    expect(again.status).toBe(404);
    expect(posted).toHaveLength(1);
  });

  it("リポジトリの管理する人が、そのリポジトリのチャンネルに送る", async () => {
    await setChannel(lead, "C0AAAAAAA", null);
    expect((await tryIt(DEV, "acme/app")).status).toBe(403);
    expect((await tryIt(lead, "acme/web")).status).toBe(403);
    expect((await tryIt(BOSS, "acme/none")).status).toBe(400);
    expect((await tryIt(lead, "acme/app")).status).toBe(200);
    expect(posted).toMatchObject([{ channel: "C0AAAAAAA" }]);
    expect(posted[0]?.text).toContain("Acme/app");
  });

  it.each([
    ["宛先が無い", {}, { ok: true }, "宛先がまだありません"],
    ["トークンが無い", { SLACK_BOT_TOKEN: "" }, { ok: true }, "トークンがまだありません"],
    [
      "環境の値の形が合わず、本物の DM も止まる",
      { SLACK_USERS: '{"dev-a":"U0AAAAAAA","old":"@old"}' },
      { ok: true },
      "SLACK_USERS",
    ],
    [
      "App を招いていない",
      { SLACK_USERS: '{"dev-a":"U0AAAAAAA"}' },
      { ok: false, error: "not_in_channel" },
      "/invite",
    ],
    [
      "Slack が知らない理由で断る",
      { SLACK_USERS: '{"dev-a":"U0AAAAAAA"}' },
      { ok: false, error: "team_access_not_granted" },
      "team_access_not_granted",
    ],
  ])("送れなかった理由を返す（%s）", async (_, over, reply, words) => {
    answer = reply;
    const got = await tryIt(DEV, null, over);
    expect(got.status).toBe(502);
    expect(JSON.stringify(got.body)).toContain(words);
  });

  it("宛先を登録した直後も、消した直後も、今の宛先で試す", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const put = (slack_id: string | null) =>
        changeSlackUser(consoleEnv, DEV, "acme", {
          body: { login: "dev-a", slack_id },
          now: Date.now(),
        });
      await put("U0AAAAAAA");
      expect((await tryIt(DEV, null)).status).toBe(200);
      vi.setSystemTime(Date.now() + 3_000);
      await put(null);
      expect((await tryIt(DEV, null)).status).toBe(502);
      expect(posted.map(({ channel }) => channel)).toEqual(["U0AAAAAAA"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("チャンネルを変えて 1 分たつまでは、前のチャンネルに送ることになるので断る", async () => {
    const body = { repository: "Acme/app", channel: "C0AAAAAAA", shown: null };
    const changed = await changeSlackChannel(consoleEnv, lead, "acme", { body, now: Date.now() });
    expect(changed.status).toBe(200);
    expect((await tryIt(lead, "Acme/app")).status).toBe(409);
    expect(posted).toEqual([]);
  });

  it("「停止」のリポジトリのチャンネルには送らない。自分への DM は、環境変数のリポジトリが「停止」でも送る", async () => {
    await setUser(DEV, "dev-a", "U0AAAAAAA");
    expect((await tryIt(DEV, null, { DIRECTOR_MODE: "paused" })).status).toBe(200);
    await setChannel(lead, "C0AAAAAAA", null);
    await env.DB.exec("UPDATE repositories SET mode = 'paused' WHERE repository = 'Acme/app'");
    const got = await tryIt(lead, "acme/app");
    expect(got.status).toBe(502);
    expect(JSON.stringify(got.body)).toContain("停止");
    expect(posted).toHaveLength(1);
  });

  it("本体の Worker に届かなければ、結果が無いと言う", async () => {
    const got = await testSlack(consoleEnv, DEV, "acme", {
      body: { repository: null },
      now: Date.now(),
      fetch: () => Promise.reject(new TypeError("届かない")),
    });
    expect(got).toMatchObject({ status: 502 });
    expect(JSON.stringify(got.body)).toContain("結果が届きません");
  });
});
