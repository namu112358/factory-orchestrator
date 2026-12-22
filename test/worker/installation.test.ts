/**
 * POST /github が、GitHub App のインストールの出来事で台帳を書き換える（src/ingest/installation.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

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

  it("GITHUB_REPOSITORY が無くても、外すだけの出来事は GitHub を呼ばずに止める", async () => {
    await env.DB.prepare(
      `INSERT INTO repositories (repository, mode, settings, updated_at)
       VALUES ('test-owner/two', 'live', '{}', 0)`,
    ).run();
    const got = await send(
      "installation",
      { action: "deleted", installation, repositories: repos("test-owner/two") },
      { ...APP, GITHUB_REPOSITORY: "" },
    );
    expect(got.body).toEqual({ stored: false, added: [], paused: ["test-owner/two"] });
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
