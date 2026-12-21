/**
 * POST /github が、GitHub App のインストールの出来事で台帳を書き換える（src/ingest/installation.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { handleGithub } from "../../src/ingest/ingest.ts";
import { SHADOW_ADD_MAX } from "../../src/repository/core/installation.ts";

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

async function send(event: string, payload: object, worker: Env = APP) {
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
  it("アカウントが分からない配り（GITHUB_REPOSITORY が無い）は、何も足さない", async () => {
    const got = await send(
      "installation",
      { action: "created", installation, repositories: repos("test-owner/two") },
      { ...APP, GITHUB_REPOSITORY: "" },
    );
    expect(got.body["added"]).toEqual([]);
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
