/**
 * 管理画面での Slack の登録（src/console/slack-api.ts）と、本体の Worker がその値で動くこと
 * （src/dispatch/stored-connections.ts）。鍵・トークンはすべて作り物
 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { connectSlack, disconnectSlack, showSlack } from "../../src/console/slack-api.ts";
import {
  connectionsUnknown,
  forgetStoredConnections,
  withStoredConnections,
} from "../../src/dispatch/stored-connections.ts";
import app from "../../src/index.ts";
import { SLACK_POST_URL, SLACK_QUEUE_NAME } from "../../src/slack/slack.ts";
import { newKey } from "./support/stored-port.ts";

const NOW = 1_800_000_000_000;
const TOKEN = "xoxb-test-not-a-real-token-QX77";
const SECRET = "0123456789abcdef0123456789abcdef";
const INPUT = { bot_token: TOKEN, signing_secret: SECRET };
const OK = { ok: true, team: "Acme HQ", user: "factory-acme" };

let mine: Awaited<ReturnType<typeof newKey>>;
let other: Awaited<ReturnType<typeof newKey>>;

beforeAll(async () => {
  mine = await newKey();
  other = await newKey();
});

const publish = (key: typeof mine) =>
  env.DB.prepare(
    `INSERT OR REPLACE INTO fire_port_keys (account, key_id, public_jwk, updated_at)
     VALUES ('acme', ?, ?, 0)`,
  )
    .bind(key.keyId, key.publicJwk)
    .run();

beforeEach(() => publish(mine));

afterEach(async () => {
  vi.restoreAllMocks();
  forgetStoredConnections();
  await env.DB.exec("DELETE FROM connections");
  await env.DB.exec("DELETE FROM fire_port_keys");
  await env.DB.exec("DELETE FROM worker_status");
});

const consoleEnv = { DB: env.DB, CONSOLE_ADMINS: "boss" };
const person = (login: string) => ({
  login,
  accounts: ["acme"],
  view: "view",
  sub: "access-user",
  exp: NOW + 600_000,
});
const BOSS = person("Boss");

type Reply = { body?: unknown; status?: number; scopes?: string | null };

function slack({ body = OK, status = 200, scopes = "chat:write,im:write" }: Reply = {}) {
  return vi.fn<typeof fetch>(() =>
    Promise.resolve(
      Response.json(body, {
        status,
        headers: scopes === null ? {} : { "x-oauth-scopes": scopes },
      }),
    ),
  );
}

const connect = (reply?: Reply, body: unknown = INPUT, who = BOSS) => {
  const fetcher = slack(reply);
  return connectSlack(consoleEnv, who, "acme", { body, now: NOW, fetch: fetcher }).then(
    (answer) => ({ ...answer, fetcher }),
  );
};

const PLACED = { SLACK_BOT_TOKEN: "xoxb-from-env", SLACK_SIGNING_SECRET: "from-env" };
const worker = (key = mine, over: object = {}) =>
  ({ DB: env.DB, FIRE_PORTS_PRIVATE_KEY: key.privateJwk, ...PLACED, ...over }) as {
    DB: D1Database;
    SLACK_BOT_TOKEN?: string;
    SLACK_SIGNING_SECRET?: string;
  };

const DOWN = {
  prepare: () => {
    throw new Error("D1_ERROR: Network connection lost.");
  },
};

const STORED = { SLACK_BOT_TOKEN: TOKEN, SLACK_SIGNING_SECRET: SECRET };

describe("Slack の登録", () => {
  it("確かめてから暗号で置き、本体の Worker だけが開ける。D1・答え・ログに値が出ない", async () => {
    const logs = (["log", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const { fetcher, ...saved } = await connect({}, { ...INPUT, bot_token: ` ${TOKEN}\n` });
    expect(saved.status).toBe(200);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://slack.com/api/auth.test");
    const shown = await showSlack(consoleEnv, person("dev-a"), "acme");
    expect(shown.body).toMatchObject({
      admin: false,
      ready: true,
      source: "stored",
      stored: {
        current: true,
        shown: { team: "Acme HQ", bot: "factory-acme" },
        updated_by: "boss",
      },
    });
    const seen = JSON.stringify([
      saved,
      shown,
      await env.DB.prepare("SELECT * FROM connections").all(),
      logs.map((log) => log.mock.calls),
    ]);
    expect(seen).not.toContain(TOKEN);
    expect(seen).not.toContain(SECRET);
    expect(await withStoredConnections(worker())).toMatchObject(STORED);
  });

  it.each([
    ["Slack が断る", { body: { ok: false, error: "invalid_auth" } }, 400, "invalid_auth"],
    ["権限が足りない", { scopes: "chat:write" }, 400, "im:write"],
    ["Slack が混んでいる", { body: { ok: false, error: "ratelimited" } }, 502, "時間をおいて"],
    ["Slack の答えが読めない", { body: "x", status: 500 }, 502, "時間をおいて"],
  ])("%sトークンは、置かずに断る", async (_, reply, status, words) => {
    const answer = await connect(reply);
    expect(answer.status).toBe(status);
    expect(JSON.stringify(answer.body)).toContain(words);
    expect(await env.DB.prepare("SELECT * FROM connections").first()).toBeNull();
  });

  it("管理しない人・形の合わない値・鍵の無いアカウントは、Slack に聞かずに断る", async () => {
    const refused = [
      await connect({}, INPUT, person("dev-a")),
      await connect({}, { ...INPUT, bot_token: "xoxp-user-token-not-real" }),
      await env.DB.exec("DELETE FROM fire_port_keys").then(() => connect()),
    ];
    expect(refused.map(({ status }) => status)).toEqual([403, 400, 409]);
    for (const { fetcher } of refused) expect(fetcher).not.toHaveBeenCalled();
    expect((await disconnectSlack(consoleEnv, person("dev-a"), "acme")).status).toBe(403);
  });

  it("登録が無ければ、環境の値で動いているかと、設定を入れ済みの App の作成の画面を出す", async () => {
    await env.DB.prepare(
      "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, 0)",
    )
      .bind(JSON.stringify({ url: "https://worker.example", slack_env: true }))
      .run();
    const { body } = await showSlack(consoleEnv, BOSS, "acme");
    const { source, create_url: url } = body as { source: string; create_url: string };
    expect(source).toBe("env");
    const manifest: unknown = JSON.parse(new URL(url).searchParams.get("manifest_json") ?? "");
    expect(manifest).toMatchObject({
      oauth_config: { scopes: { bot: ["chat:write", "im:write"] } },
      settings: { interactivity: { request_url: "https://worker.example/slack" } },
    });
  });
});

describe("前の版の本体の Worker", () => {
  it("環境の値で動いているかを伝えていなければ、分からないと出す", async () => {
    await env.DB.prepare(
      "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', '{}', 0)",
    ).run();
    expect((await showSlack(consoleEnv, BOSS, "acme")).body).toMatchObject({ source: "unknown" });
  });
});

describe("Slack を変えられる人", () => {
  const seenAs = async (admin: string[], registered: string) => {
    await env.DB.prepare(
      `INSERT OR REPLACE INTO console_views (id, account, repositories, admin_repositories, expires_at)
       VALUES ('view', 'acme', '["acme/app","acme/own"]', ?, ?)`,
    )
      .bind(JSON.stringify(admin), NOW + 600_000)
      .run();
    await env.DB.prepare(
      "INSERT OR REPLACE INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'shadow', '{}', 0)",
    )
      .bind(registered)
      .run();
  };

  afterEach(async () => {
    await env.DB.exec("DELETE FROM console_views");
    await env.DB.exec("DELETE FROM repositories WHERE repository = 'Acme/app'");
  });

  it("台帳のリポジトリの Admin は、登録も削除もできる", async () => {
    await seenAs(["acme/app"], "Acme/app");
    const dev = person("dev-a");
    expect((await connect({}, INPUT, dev)).status).toBe(200);
    expect((await showSlack(consoleEnv, dev, "acme")).body).toMatchObject({ admin: true });
    expect((await disconnectSlack(consoleEnv, dev, "acme")).status).toBe(200);
  });

  it("台帳に無いリポジトリだけの Admin と、ほかのアカウントでは、変えられない", async () => {
    await seenAs(["acme/own"], "Acme/app");
    expect((await connect({}, INPUT, person("dev-a"))).status).toBe(403);
    await seenAs(["acme/app"], "Acme/app");
    expect((await disconnectSlack(consoleEnv, person("dev-a"), "other")).status).toBe(403);
  });
});

describe("登録した値で動く本体の Worker", () => {
  it("登録が無い・ほかのアカウントだけが登録した Worker は、渡した環境の値のまま動く", async () => {
    const plain = worker();
    expect(await withStoredConnections(plain)).toBe(plain);
    await connect();
    forgetStoredConnections();
    const elsewhere = worker(other, { GITHUB_REPOSITORY: "elsewhere/app" });
    expect(await withStoredConnections(elsewhere)).toBe(elsewhere);
  });

  it("登録を消すと、1 分で環境の値に戻る", async () => {
    await connect();
    expect(await withStoredConnections(worker(), { now: NOW })).toMatchObject(STORED);
    await disconnectSlack(consoleEnv, BOSS, "acme");
    expect(await withStoredConnections(worker(), { now: NOW + 59_000 })).toMatchObject(STORED);
    expect(await withStoredConnections(worker(), { now: NOW + 60_000 })).toMatchObject(PLACED);
  });

  it.each([
    ["新しい公開鍵を置いた後", true, () => other.privateJwk],
    ["新しい公開鍵を置く前", false, () => other.privateJwk],
    ["鍵を外した後", false, () => ""],
  ])("鍵を替えて開けない登録では、前の環境の値に戻さず、送らない（%s）", async (_, placed, key) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await connect();
    if (placed) await publish(other);
    const got = await withStoredConnections(
      worker(mine, { FIRE_PORTS_PRIVATE_KEY: key(), GITHUB_REPOSITORY: "Acme/app" }),
    );
    expect(got.SLACK_BOT_TOKEN).toBeUndefined();
    expect(got.SLACK_SIGNING_SECRET).toBeUndefined();
    if (!placed) return;
    expect((await showSlack(consoleEnv, BOSS, "acme")).body).toMatchObject({
      stored: { current: false },
    });
  });

  it("名前を変えたアカウントでは、新しい名前の登録を使う", async () => {
    await env.DB.prepare(
      "INSERT INTO fire_port_keys (account, key_id, public_jwk, updated_at) VALUES ('acme-old', ?, ?, -1)",
    )
      .bind(mine.keyId, mine.publicJwk)
      .run();
    await connect();
    expect(await withStoredConnections(worker())).toMatchObject(STORED);
  });

  it("自分のアカウントが分からない間（App の持ち主も名前も無い）は、環境の値に戻さない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await connect();
    const got = await withStoredConnections(worker(other, { GITHUB_REPOSITORY: "" }), { now: NOW });
    expect(connectionsUnknown(got)).toBe(true);
    expect(got.SLACK_BOT_TOKEN).toBeUndefined();
    await publish(other);
    expect(connectionsUnknown(await withStoredConnections(worker(other), { now: NOW + 1 }))).toBe(
      false,
    );
  });

  it("D1 を読めない間は、前に読めた値のまま動く。1 度も読めていなければ、環境の値で動かず、次の要求で読み直す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await connect();
    const down = worker(mine, { DB: DOWN });
    const unread = await withStoredConnections(down, { now: NOW });
    expect(connectionsUnknown(unread)).toBe(true);
    expect(unread.SLACK_BOT_TOKEN).toBeUndefined();
    expect(await withStoredConnections(worker(), { now: NOW + 1 })).toMatchObject(STORED);
    expect(await withStoredConnections(down, { now: NOW + 120_000 })).toMatchObject(STORED);
  });
});

describe("本体の Worker の入り口", () => {
  const live = (over: object = {}) =>
    ({
      ...env,
      ...worker(mine, { DIRECTOR_MODE: "live", SLACK_DIGEST_CHANNEL: "C0CCCCCCC", ...over }),
    }) as unknown as Env;

  const digest = () => ({
    kind: "digest",
    id: `digest:${crypto.randomUUID()}`,
    at: NOW,
    count: 1,
    groups: [],
  });
  const deliver = async (on: Env, attempts = 1, body: object = digest()) => {
    const message = { id: "m-0", timestamp: new Date(NOW), attempts, body };
    const batch = createMessageBatch(SLACK_QUEUE_NAME, [message]);
    await app.queue(batch, on);
    return getQueueResult(batch, createExecutionContext());
  };

  const press = async (on: Env) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = "payload=%7B%7D";
    const utf8 = (text: string) => new TextEncoder().encode(text);
    const hmac = { name: "HMAC", hash: "SHA-256" };
    const key = await crypto.subtle.importKey("raw", utf8(SECRET), hmac, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, utf8(`v0:${timestamp}:${body}`));
    const signature = `v0=${new Uint8Array(mac).toHex()}`;
    const headers = { "x-slack-request-timestamp": timestamp, "x-slack-signature": signature };
    const init = { method: "POST", headers, body };
    const request = new Request<unknown, IncomingRequestCfProperties>(
      "https://worker.example/slack",
      init,
    );
    return app.fetch(request, on, createExecutionContext());
  };

  it("登録したトークンで Slack に送り、登録した Signing Secret でボタンの署名を確かめる", async () => {
    await connect();
    const sent: (string | null)[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const request = new Request(input, init);
      if (request.url === SLACK_POST_URL) sent.push(request.headers.get("authorization"));
      return Promise.resolve(Response.json({ ok: true, channel: "C0CCCCCCC", ts: "1.1" }));
    });
    expect((await deliver(live())).explicitAcks).toEqual(["m-0"]);
    expect(sent).toEqual([`Bearer ${TOKEN}`]);
    expect((await press(live())).status).toBe(200);
  });

  it("読めないまま受け直しの上限に達した知らせと、形の合わない知らせは、ログに残して受け取る", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const down = live({ DB: DOWN });
    expect((await deliver(down, 20)).explicitAcks).toEqual(["m-0"]);
    expect(JSON.stringify(log.mock.calls)).toContain("知らせをあきらめました");
    expect((await deliver(down, 1, { kind: "?" })).explicitAcks).toEqual(["m-0"]);
    expect(JSON.stringify(log.mock.calls)).toContain("知らせの形が合いません");
  });

  it("登録があるかを読めない間は、知らせをキューに戻し、ボタンには 503 を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { explicitAcks, ...result } = await deliver(live({ DB: DOWN }));
    expect(explicitAcks).toEqual([]);
    expect(result.retryBatch.retry || result.retryMessages.length > 0).toBe(true);
    expect((await press(live({ DB: DOWN }))).status).toBe(503);
  });
});
