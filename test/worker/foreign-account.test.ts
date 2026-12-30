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
import { sign } from "./support/factory.ts";

type Row = { repository: string; mode: string };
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
  const github = ((input: RequestInfo | URL) => {
    asked.push(new URL(String(input)).pathname);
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
  return {
    delivery,
    status: response.status,
    body: await response.json<Record<string, unknown>>(),
  };
}

const insert = async (...rows: Row[]) => {
  for (const { repository, mode } of rows)
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, '{}', 0)",
    )
      .bind(repository, mode)
      .run();
};

const ledger = async () =>
  (await env.DB.prepare("SELECT repository, mode FROM repositories ORDER BY repository").all<Row>())
    .results;

const unique = () => crypto.randomUUID();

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

  const label = ({ repository, app = true, ...rest }: Labeled) =>
    deliver({
      event: "issues",
      payload: {
        action: "labeled",
        issue: { number: 7, title: "題", labels: [{ name: "next:implement" }] },
        label: { name: "next:implement" },
        sender: { login: "someone" },
        repository: { full_name: repository },
        ...(app ? { installation: { id: 1 } } : {}),
      },
      ...rest,
    });

  const received = ({ director, delivery }: { director: string; delivery: string }) =>
    runInDurableObject(
      env.DIRECTOR.getByName(director),
      (_: Director, state) =>
        state.storage.sql
          .exec("SELECT delivery_id FROM deliveries WHERE delivery_id = ?", delivery)
          .toArray().length,
    );

  const recorded = async ({ delivery }: { delivery: string }) =>
    (
      await env.DB.prepare("SELECT repository FROM github_events WHERE delivery_id = ?")
        .bind(delivery)
        .all()
    ).results.length;

  it("台帳に行があっても、D1 にもオーケストレーターにも渡さない", async () => {
    const repository = `stranger/${unique()}`;
    await insert({ repository, mode: "live" });
    for (const own of [env.GITHUB_REPOSITORY, ""]) {
      const got = await label({ repository, own, github: ownedByApp().github });
      expect(got).toMatchObject({ status: 200, body: { stored: false, unwatched: true } });
      expect(await recorded(got)).toBe(0);
      expect(await received({ director: repository, delivery: got.delivery })).toBe(0);
      expect(await received({ director: "main", delivery: got.delivery })).toBe(0);
    }
  });

  it("リポジトリの名前を置かず、台帳も空の配りでも受けない", async () => {
    const got = await label({
      repository: "stranger/repo",
      own: "",
      github: ownedByApp().github,
    });
    expect(got.body).toEqual({ stored: false, unwatched: true });
    expect(await recorded(got)).toBe(0);
  });

  it("環境変数の持ち主と App の持ち主が違う配りで、どちらのアカウントの出来事も処理する", async () => {
    const [mine, apps] = [`test-owner/${unique()}`, `app-owner/${unique()}`];
    await insert({ repository: mine, mode: "shadow" }, { repository: apps, mode: "shadow" });
    const { asked, github } = ownedByApp();
    const first = await label({ repository: mine.toUpperCase(), github });
    expect(first.body).toEqual({ stored: true });
    expect(await received({ director: mine, delivery: first.delivery })).toBe(1);
    expect(asked, "環境変数の持ち主と同じなら GitHub を呼ばない").toEqual([]);
    const second = await label({ repository: apps, github });
    expect(second.body).toEqual({ stored: true });
    expect(await received({ director: apps, delivery: second.delivery })).toBe(1);
    expect(asked).toEqual(["/app"]);
  });

  it("App の持ち主を読まないと決められず、読めなければ、記録せずに 503 を返す", async () => {
    const repository = `app-owner/${unique()}`;
    await insert({ repository, mode: "live" });
    const got = await label({ repository, github: down });
    expect(got.status).toBe(503);
    expect(await recorded(got)).toBe(0);
    expect(await received({ director: repository, delivery: got.delivery })).toBe(0);
  });

  it("installation の無い出来事（リポジトリの Webhook）は、持ち主を確かめずに台帳で決める", async () => {
    const repository = `stranger/${unique()}`;
    await insert({ repository, mode: "shadow" });
    const got = await label({ repository, app: false, github: down });
    expect(got.body).toEqual({ stored: true });
    expect(await received({ director: repository, delivery: got.delivery })).toBe(1);
  });
});

describe("よそのアカウントのインストールの出来事", () => {
  const installation = { id: 1, app_id: 42 };
  const repos = (...names: string[]) => names.map((full_name) => ({ full_name }));

  it.each([
    { title: "入れた", action: "created", key: "repositories" },
    { title: "外した", action: "deleted", key: "repositories" },
    { title: "一時停止", action: "suspend", key: "repositories" },
    { title: "一時停止の解除", action: "unsuspend", key: "repositories" },
    { title: "リポジトリを足した", action: "added", key: "repositories_added" },
    { title: "リポジトリを外した", action: "removed", key: "repositories_removed" },
  ])("$title ときも、同じ名前の行を変えず、行も足さない", async ({ action, key }) => {
    await insert({ repository: "stranger/repo", mode: "live" });
    const whole = key === "repositories";
    for (const own of ["", env.GITHUB_REPOSITORY]) {
      for (const name of ["Stranger/repo", "stranger/new"]) {
        const got = await deliver({
          event: whole ? "installation" : "installation_repositories",
          payload: {
            action,
            installation,
            ...(whole ? {} : { repositories_added: [], repositories_removed: [] }),
            [key]: repos(name),
          },
          own,
          github: ownedByApp().github,
        });
        expect(got).toMatchObject({ status: 200, body: { stored: false, added: [], paused: [] } });
      }
    }
    expect(await ledger()).toEqual([{ repository: "stranger/repo", mode: "live" }]);
  });

  it("環境変数の持ち主と App の持ち主が違う配りで、どちらのアカウントの外す出来事でも止める", async () => {
    const names = ["app-owner/tool", "stranger/repo", "test-owner/two"];
    await insert(...names.map((repository) => ({ repository, mode: "live" })));
    const got = await deliver({
      event: "installation",
      payload: { action: "deleted", installation, repositories: repos(...names) },
      github: ownedByApp().github,
    });
    expect(new Set(got.body["paused"] as string[])).toEqual(
      new Set(["test-owner/two", "app-owner/tool"]),
    );
    expect(await ledger()).toEqual([
      { repository: "app-owner/tool", mode: "paused" },
      { repository: "stranger/repo", mode: "live" },
      { repository: "test-owner/two", mode: "paused" },
    ]);
  });

  it("App の持ち主を読まないと決められず、読めなければ、足すほうも書かずに 503 を返す", async () => {
    await insert({ repository: "app-owner/tool", mode: "live" });
    const nameless = await deliver({
      event: "installation",
      payload: { action: "deleted", installation, repositories: repos("app-owner/tool") },
      own: "",
      github: down,
    });
    expect(nameless.status).toBe(503);
    const mixed = await deliver({
      event: "installation_repositories",
      payload: {
        action: "added",
        installation,
        repositories_added: repos("test-owner/new"),
        repositories_removed: repos("app-owner/tool"),
      },
      github: down,
    });
    expect(mixed.status).toBe(503);
    expect(await ledger()).toEqual([{ repository: "app-owner/tool", mode: "live" }]);
  });
});
