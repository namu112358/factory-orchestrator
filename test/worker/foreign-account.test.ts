/**
 * POST /github が、よそのアカウントに入った App の出来事を受けない（src/ingest/foreign.ts・src/ingest/installation.ts）
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { forgetReadTokens } from "../../src/github/read-token.ts";
import { handleGithub } from "../../src/ingest/ingest.ts";
import { testAppPem } from "./support/app-key.ts";
import { issueLabel, sign, T0 } from "./support/factory.ts";

type Delivery = {
  event: string;
  payload: object;
  /** 環境変数のリポジトリ */
  own?: string;
  github: typeof fetch;
};

const down = (() => Promise.resolve(new Response(null, { status: 500 }))) as typeof fetch;

/** App の持ち主が App-Owner の GitHub。asked は呼ばれたパス */
const ownedByApp = () => {
  const asked: string[] = [];
  const github = ((input: string) => {
    asked.push(new URL(input).pathname);
    return Promise.resolve(Response.json({ owner: { login: "App-Owner" } }));
  }) as typeof fetch;
  return { asked, github };
};

async function deliver({ event, payload, own = env.GITHUB_REPOSITORY, github }: Delivery) {
  const delivery = `foreign-${crypto.randomUUID()}`;
  const body = JSON.stringify(payload);
  const headers = {
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": delivery,
    "x-hub-signature-256": await sign(env.GITHUB_WEBHOOK_SECRET, body),
  };
  const worker = {
    ...env,
    GITHUB_REPOSITORY: own,
    GITHUB_APP_ID: "42",
    GITHUB_APP_PRIVATE_KEY: await testAppPem(),
  } as unknown as Env;
  const request = new Request("https://worker.example/github", { method: "POST", headers, body });
  const response = await handleGithub(request, worker, github);
  return { delivery, status: response.status, body: await response.json() };
}

/** 台帳に行を足す（リポジトリ → 動かし方） */
const insert = (rows: Record<string, string>) =>
  env.DB.batch(
    Object.entries(rows).map((row) =>
      env.DB.prepare(
        "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, '{}', 0)",
      ).bind(...row),
    ),
  );

const ledger = async () =>
  Object.fromEntries(await env.DB.prepare("SELECT repository, mode FROM repositories").raw());

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  forgetReadTokens();
  await env.DB.exec("DELETE FROM repositories");
});

describe("App の Webhook で届いた、よそのアカウントのリポジトリの出来事", () => {
  type Labeled = { repository: string; own?: string; app?: boolean; github: typeof fetch };

  /** 送った答えと、D1 の記録があるか（recorded）・受け取ったオーケストレーター（sent） */
  const label = async ({ repository, app = true, ...rest }: Labeled) => {
    const { event, payload } = issueLabel(7, "next:implement", T0);
    const from = { repository: { full_name: repository }, ...(app && { installation: { id: 1 } }) };
    const got = await deliver({ event, payload: { ...payload, ...from }, ...rest });
    const row = env.DB.prepare("SELECT 1 FROM github_events WHERE delivery_id = ?");
    const recorded = (await row.bind(got.delivery).first()) !== null;
    const sent: string[] = [];
    for (const director of [repository.toLowerCase(), "main"])
      await runInDurableObject(env.DIRECTOR.getByName(director), (_: Director, { storage }) => {
        const found = storage.sql.exec(
          "SELECT 1 FROM deliveries WHERE delivery_id = ?",
          got.delivery,
        );
        if (found.toArray().length > 0) sent.push(director);
      });
    return { status: got.status, body: got.body, recorded, sent };
  };
  const ignored = {
    status: 200,
    body: { stored: false, unwatched: true },
    recorded: false,
    sent: [],
  };
  const taken = { status: 200, body: { stored: true }, recorded: true };

  it("台帳に行があっても、D1 にもオーケストレーターにも渡さない", async () => {
    const repository = `stranger/${crypto.randomUUID()}`;
    await insert({ [repository]: "live" });
    for (const own of [env.GITHUB_REPOSITORY, ""])
      expect(await label({ repository, own, ...ownedByApp() })).toEqual(ignored);
  });

  it("リポジトリの名前を置かず、台帳も空の配りでも受けない", async () => {
    const repository = `stranger/${crypto.randomUUID()}`;
    expect(await label({ repository, own: "", ...ownedByApp() })).toEqual(ignored);
  });

  it("環境変数の持ち主と App の持ち主が違う配りで、どちらのアカウントの出来事も処理する", async () => {
    const [mine, apps] = [`test-owner/${crypto.randomUUID()}`, `app-owner/${crypto.randomUUID()}`];
    await insert({ [mine]: "shadow", [apps]: "shadow" });
    const { asked, github } = ownedByApp();
    const first = await label({ repository: mine.toUpperCase(), github });
    expect(first).toEqual({ ...taken, sent: [mine] });
    expect(asked, "環境変数の持ち主と同じなら GitHub を呼ばない").toEqual([]);
    expect(await label({ repository: apps, github })).toEqual({ ...taken, sent: [apps] });
    expect(asked).toEqual(["/app"]);
  });

  it("App の持ち主を読まないと決められず、読めなければ、記録せずに 503 を返す", async () => {
    const repository = `app-owner/${crypto.randomUUID()}`;
    await insert({ [repository]: "live" });
    const refused = { status: 503, recorded: false, sent: [] };
    expect(await label({ repository, github: down })).toMatchObject(refused);
  });

  it("installation の無い出来事（リポジトリの Webhook）は、持ち主を確かめずに台帳で決める", async () => {
    const repository = `stranger/${crypto.randomUUID()}`;
    await insert({ [repository]: "shadow" });
    const sent = [repository];
    expect(await label({ repository, app: false, github: down })).toEqual({ ...taken, sent });
  });
});

describe("よそのアカウントのインストールの出来事", () => {
  const installation = { id: 1, app_id: 42 };
  const repos = (...names: string[]) => names.map((full_name) => ({ full_name }));

  const whole = (change: object) => ({
    event: "installation",
    payload: { installation, ...change },
  });
  const moved = (change: object) => ({
    event: "installation_repositories",
    payload: { installation, repositories_added: [], repositories_removed: [], ...change },
  });
  const deleted = (...names: string[]) =>
    whole({ action: "deleted", repositories: repos(...names) });

  it.each([
    { title: "入れた", make: whole, action: "created", key: "repositories" },
    { title: "外した", make: whole, action: "deleted", key: "repositories" },
    { title: "一時停止", make: whole, action: "suspend", key: "repositories" },
    { title: "一時停止の解除", make: whole, action: "unsuspend", key: "repositories" },
    { title: "リポジトリを足した", make: moved, action: "added", key: "repositories_added" },
    { title: "リポジトリを外した", make: moved, action: "removed", key: "repositories_removed" },
  ])("$title ときも、同じ名前の行を変えず、行も足さない", async ({ make, action, key }) => {
    await insert({ "stranger/repo": "live" });
    for (const own of ["", env.GITHUB_REPOSITORY]) {
      for (const name of ["Stranger/repo", "stranger/new"]) {
        const got = await deliver({
          ...make({ action, [key]: repos(name) }),
          own,
          ...ownedByApp(),
        });
        expect(got).toMatchObject({ status: 200, body: { stored: false, added: [], paused: [] } });
      }
    }
    expect(await ledger()).toEqual({ "stranger/repo": "live" });
  });

  it("環境変数の持ち主と App の持ち主が違う配りで、どちらのアカウントの外す出来事でも止める", async () => {
    const live = { "app-owner/tool": "live", "stranger/repo": "live", "test-owner/two": "live" };
    await insert(live);
    await deliver({ ...deleted(...Object.keys(live)), ...ownedByApp() });
    const stopped = { "app-owner/tool": "paused", "test-owner/two": "paused" };
    expect(await ledger()).toEqual({ ...live, ...stopped });
  });

  it("環境変数のリポジトリが無い配りでも、App の持ち主の外す出来事で止める", async () => {
    await insert({ "app-owner/tool": "live" });
    const got = await deliver({ ...deleted("app-owner/tool"), own: "", ...ownedByApp() });
    expect(got.body).toEqual({ stored: false, added: [], paused: ["app-owner/tool"] });
  });

  it("App の持ち主を読まないと決められず、読めなければ、足すほうも書かずに 503 を返す", async () => {
    await insert({ "app-owner/tool": "live" });
    const nameless = await deliver({ ...deleted("app-owner/tool"), own: "", github: down });
    expect(nameless.status).toBe(503);
    const change = {
      action: "added",
      repositories_added: repos("test-owner/new"),
      repositories_removed: repos("app-owner/tool"),
    };
    const mixed = await deliver({ ...moved(change), github: down });
    expect(mixed.status).toBe(503);
    expect(await ledger()).toEqual({ "app-owner/tool": "live" });
  });
});
