/**
 * POST /github が、GitHub App のインストールの出来事で台帳を書き換える（src/ingest/installation.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetReadTokens } from "../../src/github/read-token.ts";
import { handleGithub } from "../../src/ingest/ingest.ts";
import { SHADOW_ADD_MAX } from "../../src/repository/core/installation.ts";
import { testAppPem } from "./support/app-key.ts";

const encoder = new TextEncoder();
const APP = { ...env, GITHUB_APP_ID: "42" } as unknown as Env;

async function sign(body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.GITHUB_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return `sha256=${mac.toHex()}`;
}

const never = (() => Promise.reject(new Error("GitHub を呼ばない"))) as typeof fetch;

async function send(event: string, payload: object, worker: Env = APP, fetcher = never) {
  const body = JSON.stringify(payload);
  const response = await handleGithub(
    new Request("https://worker.example/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": `install-${crypto.randomUUID()}`,
        "x-hub-signature-256": await sign(body),
      },
      body,
    }),
    worker,
    fetcher,
  );
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

const repos = (...names: string[]) => names.map((full_name) => ({ full_name }));
const installation = { id: 1, app_id: 42 };

const rows = async () =>
  (
    await env.DB.prepare(
      "SELECT repository, mode, settings FROM repositories ORDER BY repository",
    ).all<{ repository: string; mode: string; settings: string }>()
  ).results;

afterEach(async () => {
  vi.restoreAllMocks();
  forgetReadTokens();
  await env.DB.exec("DELETE FROM repositories");
});

describe("App のインストールの出来事", () => {
  it("入れたリポジトリを影で台帳に足す（環境変数のリポジトリは足さない）", async () => {
    const got = await send("installation", {
      action: "created",
      installation,
      repositories: repos("test-owner/two", env.GITHUB_REPOSITORY.toUpperCase()),
    });
    expect(got).toEqual({
      status: 200,
      body: { stored: false, added: ["test-owner/two"], paused: [] },
    });
    expect(await rows()).toEqual([
      { repository: "test-owner/two", mode: "shadow", settings: "{}" },
    ]);
  });

  it("影で足したリポジトリに、流れのラベルを作る頼みを積む（止め札で足したときは積まない）", async () => {
    const sent: unknown[] = [];
    const queued = {
      ...APP,
      GITHUB_SYNC_QUEUE: {
        send: (body: unknown) => {
          sent.push(body);
          return Promise.resolve();
        },
      },
    } as unknown as Env;
    await send(
      "installation",
      {
        action: "created",
        installation,
        repositories: repos("test-owner/two", "test-owner/three"),
      },
      queued,
    );
    expect(sent).toEqual([
      { kind: "label-setup", repository: "test-owner/two" },
      { kind: "label-setup", repository: "test-owner/three" },
    ]);
    const many = Array.from({ length: SHADOW_ADD_MAX + 1 }, (_, i) => `test-owner/many-${i}`);
    await send(
      "installation_repositories",
      {
        action: "added",
        installation,
        repositories_added: repos(...many),
        repositories_removed: [],
      },
      queued,
    );
    expect(sent).toHaveLength(2);
  });

  it("もう行のあるリポジトリは変えない（綴りの大文字と小文字が違っても）", async () => {
    await env.DB.prepare(
      `INSERT INTO repositories (repository, mode, settings, updated_at)
       VALUES ('test-owner/two', 'live', '{"BASE_BRANCH":"develop"}', 0)`,
    ).run();
    const got = await send("installation_repositories", {
      action: "added",
      installation,
      repositories_added: repos("Test-Owner/Two", "test-owner/three"),
      repositories_removed: [],
    });
    expect(got.body["added"]).toEqual(["test-owner/three"]);
    expect(await rows()).toEqual([
      { repository: "test-owner/three", mode: "shadow", settings: "{}" },
      { repository: "test-owner/two", mode: "live", settings: '{"BASE_BRANCH":"develop"}' },
    ]);
  });

  it("外したリポジトリは、行と設定を残して止める", async () => {
    await env.DB.prepare(
      `INSERT INTO repositories (repository, mode, settings, updated_at)
       VALUES ('test-owner/two', 'live', '{"BASE_BRANCH":"develop"}', 0), ('test-owner/three', 'live', '{}', 0)`,
    ).run();
    const got = await send("installation_repositories", {
      action: "removed",
      installation,
      repositories_added: [],
      repositories_removed: repos("TEST-OWNER/two", "test-owner/unknown"),
    });
    expect(got.body).toEqual({ stored: false, added: [], paused: ["test-owner/two"] });
    expect(await rows()).toEqual([
      { repository: "test-owner/three", mode: "live", settings: "{}" },
      { repository: "test-owner/two", mode: "paused", settings: '{"BASE_BRANCH":"develop"}' },
    ]);
  });

  it("一度に足す数が上限を超えたら、止め札で足す", async () => {
    const many = Array.from({ length: SHADOW_ADD_MAX + 1 }, (_, i) => `test-owner/many-${i}`);
    await send("installation", { action: "created", installation, repositories: repos(...many) });
    const got = await rows();
    expect(got).toHaveLength(SHADOW_ADD_MAX + 1);
    expect(got.every((row) => row.mode === "paused")).toBe(true);
  });

  it("環境変数のリポジトリと違うアカウントのリポジトリは足さない", async () => {
    const got = await send("installation", {
      action: "created",
      installation,
      repositories: repos("stranger/repo", "test-owner/two"),
    });
    expect(got.body["added"]).toEqual(["test-owner/two"]);
    expect((await rows()).map((row) => row.repository)).toEqual(["test-owner/two"]);
  });
});

describe("App のインストールの出来事と、管理画面の控え", () => {
  const views = async () =>
    (
      await env.DB.prepare(
        "SELECT account, repositories, admin_repositories FROM console_views ORDER BY account",
      ).all<{
        account: string;
        repositories: string;
        admin_repositories: string;
      }>()
    ).results.map((row) => [
      row.account,
      JSON.parse(row.repositories) as unknown,
      JSON.parse(row.admin_repositories) as unknown,
    ]);
  const added = (type: string, ...names: string[]) => ({
    action: "added",
    installation: { ...installation, account: { login: "Test-Owner", type } },
    repositories_added: repos(...names),
    repositories_removed: [],
  });

  beforeEach(async () => {
    await env.DB.exec(
      `INSERT INTO console_views (id, account, relation, repositories, admin_repositories, expires_at) VALUES ('v', 'test-owner', 'self', '["test-owner/one"]', '["test-owner/one"]', 1), ('v', 'other', 'organization', '["other/tool"]', '[]', 1)`,
    );
  });
  afterEach(async () => {
    await env.DB.exec("DELETE FROM console_views");
  });

  it("個人のアカウントに入れたら、ログイン中の持ち主の控えに足す（台帳にもう行があっても。重ねて足さない）", async () => {
    const payload = added("User", "Test-Owner/Two", "test-owner/one", "stranger/repo");
    await send("installation_repositories", payload);
    await send("installation_repositories", payload);
    expect(await views()).toEqual([
      ["other", ["other/tool"], []],
      ["test-owner", ["test-owner/one", "test-owner/two"], ["test-owner/one", "test-owner/two"]],
    ]);
  });

  it("コラボレーターの控えと、間柄の分からない前の版の控えには足さない", async () => {
    await env.DB.exec("DELETE FROM console_views");
    await env.DB.exec(
      `INSERT INTO console_views (id, account, relation, repositories, expires_at) VALUES ('helper', 'test-owner', 'collaborator', '["test-owner/one"]', 1)`,
    );
    await env.DB.exec(
      `INSERT INTO console_views (id, account, repositories, expires_at) VALUES ('old', 'test-owner', '["test-owner/one"]', 1)`,
    );
    await send("installation_repositories", added("User", "test-owner/two"));
    const kept = ["test-owner", ["test-owner/one"], []];
    expect(await views()).toEqual([kept, kept]);
  });

  it("組織に入れたときは、だれが見られるか分からないので、控えに足さない", async () => {
    await send("installation_repositories", added("Organization", "test-owner/two"));
    expect(await views()).toEqual([
      ["other", ["other/tool"], []],
      ["test-owner", ["test-owner/one"], ["test-owner/one"]],
    ]);
    expect((await rows()).map((row) => row.repository)).toEqual(["test-owner/two"]);
  });

  it("控えに足せなくても、台帳には足す", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await env.DB.exec("ALTER TABLE console_views RENAME TO console_views_away");
    try {
      const got = await send("installation_repositories", added("User", "test-owner/two"));
      expect(got).toMatchObject({ status: 200, body: { added: ["test-owner/two"] } });
      expect(error).toHaveBeenCalled();
    } finally {
      await env.DB.exec("ALTER TABLE console_views_away RENAME TO console_views");
    }
  });
});

describe("App のインストールの出来事（足さない・止めたまま足す守り）", () => {
  it("GITHUB_REPOSITORY が無い配りは、App の持ち主のアカウントのリポジトリだけを足す", async () => {
    const asked: string[] = [];
    const github = ((input: RequestInfo | URL) => {
      asked.push(String(input));
      return Promise.resolve(Response.json({ owner: { login: "Test-Owner" } }));
    }) as typeof fetch;
    const worker = {
      ...APP,
      GITHUB_REPOSITORY: "",
      GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    } as unknown as Env;
    const payload = {
      action: "created",
      installation,
      repositories: repos("stranger/repo", "test-owner/two"),
    };
    expect((await send("installation", payload, worker, github)).body["added"]).toEqual([
      "test-owner/two",
    ]);
    await send(
      "installation_repositories",
      {
        action: "added",
        installation,
        repositories_added: repos("test-owner/three"),
        repositories_removed: [],
      },
      worker,
      github,
    );
    expect((await rows()).map((row) => row.repository)).toEqual([
      "test-owner/three",
      "test-owner/two",
    ]);
    expect(asked, "持ち主は isolate で 1 回だけ読む").toEqual([`${env.GITHUB_API_URL}/app`]);
  });

  it("GITHUB_REPOSITORY が無く、App の持ち主を読めなければ、台帳を書かずに 503 を返す", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const worker = {
      ...APP,
      GITHUB_REPOSITORY: "",
      GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    } as unknown as Env;
    const down = (() => Promise.resolve(new Response(null, { status: 500 }))) as typeof fetch;
    const got = await send(
      "installation",
      { action: "created", installation, repositories: repos("test-owner/two") },
      worker,
      down,
    );
    expect(got.status).toBe(503);
    expect(await rows()).toEqual([]);
    expect(error).toHaveBeenCalled();
    // 鍵の無い配りも同じ
    const keyless = await send(
      "installation",
      { action: "created", installation, repositories: repos("test-owner/two") },
      { ...APP, GITHUB_REPOSITORY: "" },
    );
    expect(keyless.status).toBe(503);
    expect(await rows()).toEqual([]);
  });

  it("Worker の全体が止め札の間は、止め札で足し、ラベルを作る頼みを積まない", async () => {
    const sent: unknown[] = [];
    const got = await send(
      "installation",
      { action: "created", installation, repositories: repos("test-owner/two") },
      {
        ...APP,
        DIRECTOR_MODE: "paused",
        GITHUB_SYNC_QUEUE: {
          send: (body: unknown) => {
            sent.push(body);
            return Promise.resolve();
          },
        },
      } as unknown as Env,
    );
    expect(got.body["added"]).toEqual(["test-owner/two"]);
    expect((await rows()).map((row) => row.mode)).toEqual(["paused"]);
    expect(sent).toEqual([]);
  });
});

describe("よそのアカウントのインストールの出来事", () => {
  const live = async (...names: string[]) => {
    for (const name of names)
      await env.DB.prepare(
        "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
      )
        .bind(name)
        .run();
  };
  const ownedBy = (login: string) =>
    (() => Promise.resolve(Response.json({ owner: { login } }))) as typeof fetch;
  const worker = async (repository: string) =>
    ({
      ...APP,
      GITHUB_REPOSITORY: repository,
      GITHUB_APP_PRIVATE_KEY: await testAppPem(),
    }) as unknown as Env;
  const modes = async () => (await rows()).map(({ repository, mode }) => [repository, mode]);

  const whole = (action: string) => (name: string) => ({
    event: "installation",
    payload: { action, installation, repositories: repos(name) },
  });
  const moved = (action: string, key: string) => (name: string) => ({
    event: "installation_repositories",
    payload: {
      action,
      installation,
      repositories_added: [],
      repositories_removed: [],
      [key]: repos(name),
    },
  });

  it.each([
    ["入れた", whole("created")],
    ["外した", whole("deleted")],
    ["一時停止", whole("suspend")],
    ["一時停止の解除", whole("unsuspend")],
    ["リポジトリを足した", moved("added", "repositories_added")],
    ["リポジトリを外した", moved("removed", "repositories_removed")],
  ])("%s ときも、同じ名前の行を変えず、行も足さない", async (_name, make) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await live("stranger/repo");
    for (const repository of ["", env.GITHUB_REPOSITORY]) {
      for (const name of ["Stranger/repo", "stranger/new"]) {
        const { event, payload } = make(name);
        const got = await send(event, payload, await worker(repository), ownedBy("App-Owner"));
        expect(got).toEqual({ status: 200, body: { stored: false, added: [], paused: [] } });
      }
    }
    expect(await modes()).toEqual([["stranger/repo", "live"]]);
  });

  it("環境変数の持ち主と App の持ち主が違う配りで、どちらのアカウントの外す出来事でも止める", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await live("test-owner/two", "app-owner/tool", "stranger/repo");
    const got = await send(
      "installation",
      {
        action: "deleted",
        installation,
        repositories: repos("test-owner/two", "app-owner/tool", "stranger/repo"),
      },
      await worker(env.GITHUB_REPOSITORY),
      ownedBy("App-Owner"),
    );
    expect(new Set(got.body["paused"] as string[])).toEqual(
      new Set(["test-owner/two", "app-owner/tool"]),
    );
    expect(await modes()).toEqual([
      ["app-owner/tool", "paused"],
      ["stranger/repo", "live"],
      ["test-owner/two", "paused"],
    ]);
  });

  it("App の持ち主を読まないと決められず、読めなければ、足すほうも書かずに 503 を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await live("app-owner/tool");
    const down = (() => Promise.resolve(new Response(null, { status: 500 }))) as typeof fetch;
    const nameless = await send(
      "installation",
      { action: "deleted", installation, repositories: repos("app-owner/tool") },
      await worker(""),
      down,
    );
    expect(nameless.status).toBe(503);
    const mixed = await send(
      "installation_repositories",
      {
        action: "added",
        installation,
        repositories_added: repos("test-owner/new"),
        repositories_removed: repos("app-owner/tool"),
      },
      await worker(env.GITHUB_REPOSITORY),
      down,
    );
    expect(mixed.status).toBe(503);
    expect(await modes()).toEqual([["app-owner/tool", "live"]]);
  });
});

describe("App のインストールの出来事（受けない出来事）", () => {
  it("ほかの App の出来事・App を使っていない配りでは、台帳を書かない", async () => {
    const payload = { action: "created", repositories: repos("test-owner/two") };
    const other = await send("installation", { ...payload, installation: { id: 1, app_id: 7 } });
    expect(other.body).toEqual({ stored: false, ignored: "other-app" });
    const plain = await send("installation", { ...payload, installation }, env);
    expect(plain.body).toEqual({ stored: false, ignored: "other-app" });
    expect(await rows()).toEqual([]);
  });

  it("足し外しの無い出来事は受け取って何もしない。台帳に書けなければ 500", async () => {
    const skipped = await send("installation", {
      action: "new_permissions_accepted",
      installation,
    });
    expect(skipped).toEqual({ status: 200, body: { stored: false, skipped: true } });
    const broken = {
      ...APP,
      DB: {
        prepare: () => {
          throw new Error("D1 に届かない");
        },
      },
    } as unknown as Env;
    const failed = await send(
      "installation",
      { action: "created", installation, repositories: repos("test-owner/two") },
      broken,
    );
    expect(failed.status).toBe(500);
  });
});
