/**
 * POST /github が、出来事のリポジトリでオーケストレーターを選ぶ（src/ingest/ingest.ts の scopeOfEvent）
 */
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { forgetReadTokens } from "../../src/github/read-token.ts";
import { handleGithub } from "../../src/ingest/ingest.ts";
import { testAppPem } from "./support/app-key.ts";

const encoder = new TextEncoder();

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

async function post(delivery: string, repository: string | null, issue: number) {
  const body = JSON.stringify({
    action: "labeled",
    issue: { number: issue, title: "題", labels: [{ name: "next:implement" }] },
    label: { name: "next:implement" },
    sender: { login: "someone" },
    ...(repository === null ? {} : { repository: { full_name: repository } }),
  });
  return exports.default.fetch("https://worker.example/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "issues",
      "x-github-delivery": delivery,
      "x-hub-signature-256": await sign(body),
    },
    body,
  });
}

const insert = (repository: string, mode: string) =>
  env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, '{}', 0)",
  )
    .bind(repository, mode)
    .run();

const received = (director: string, delivery: string): Promise<number> =>
  runInDurableObject(
    env.DIRECTOR.getByName(director),
    (_: Director, state) =>
      state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM deliveries WHERE delivery_id = ?", delivery)
        .one().n,
  );

const stored = async (delivery: string) =>
  await env.DB.prepare("SELECT repository FROM github_events WHERE delivery_id = ?")
    .bind(delivery)
    .first<{ repository: string }>();

const fresh = () => `scope-${crypto.randomUUID()}`;

afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM repositories");
});

describe("POST /github のリポジトリの決め方", () => {
  it("対象でないリポジトリの出来事は、受け取るだけで、D1 にもオーケストレーターにも触らない", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const delivery = fresh();
    const response = await post(delivery, "other/unwatched", 7);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ stored: false, unwatched: true });
    expect(await stored(delivery)).toBeNull();
    expect(await received("main", delivery)).toBe(0);
    expect(await received("other/unwatched", delivery)).toBe(0);
    expect(warn).toHaveBeenCalled();
  });

  it("台帳のリポジトリの出来事は、そのリポジトリのオーケストレーターに渡し、記録のリポジトリの列もそのリポジトリにする", async () => {
    const repository = `owner/${fresh()}`;
    await insert(repository, "shadow");
    const delivery = fresh();
    const response = await post(delivery, repository, 7);
    expect(await response.json()).toEqual({ stored: true });
    expect((await stored(delivery))?.repository).toBe(repository);
    expect(await received(repository, delivery)).toBe(1);
    expect(
      await received("main", delivery),
      "環境変数のリポジトリのオーケストレーターには渡さない",
    ).toBe(0);
  });

  it("2 つのリポジトリの同じ番号の Issue は、別のオーケストレーターに渡る", async () => {
    const repository = `owner/${fresh()}`;
    await insert(repository, "shadow");
    const [mine, theirs] = [fresh(), fresh()];
    await post(mine, env.GITHUB_REPOSITORY, 9);
    await post(theirs, repository.toUpperCase(), 9);
    expect(await received("main", mine)).toBe(1);
    expect(await received("main", theirs)).toBe(0);
    expect(
      await received(repository, theirs),
      "綴りの大文字・小文字が違っても同じオーケストレーター",
    ).toBe(1);
    expect(await received(repository, mine)).toBe(0);
    expect((await stored(mine))?.repository).toBe(env.GITHUB_REPOSITORY);
  });

  it("本文にリポジトリが無い出来事は、環境変数のリポジトリのものとして受ける", async () => {
    const delivery = fresh();
    await post(delivery, null, 11);
    expect(await received("main", delivery)).toBe(1);
  });

  const nameless = async (): Promise<unknown> => {
    const body = JSON.stringify({ action: "opened", repository: { full_name: "any/where" } });
    const response = await handleGithub(
      new Request("https://worker.example/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issue_comment",
          "x-github-delivery": fresh(),
          "x-hub-signature-256": await sign(body),
        },
        body,
      }),
      { ...env, GITHUB_REPOSITORY: "" } as unknown as Env,
    );
    return await response.json();
  };

  it("リポジトリの名前を置かず、台帳も空の配りは、今までどおり、どのリポジトリの出来事も自分のものとして受ける", async () => {
    expect(await nameless()).toEqual({ stored: false, skipped: true });
  });

  it("リポジトリの名前を置かず、台帳に行のある配りは、台帳に無いリポジトリの出来事を受け取るだけにする", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await insert(`owner/${fresh()}`, "shadow");
    expect(await nameless()).toEqual({ stored: false, unwatched: true });
  });

  it("台帳を読めないとき、環境変数のリポジトリの出来事は受け、ほかは 503 で断る", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = {
      ...env,
      DB: {
        ...env.DB,
        prepare: () => {
          throw new Error("D1 が落ちている");
        },
      },
    };
    const request = async (delivery: string, repository: string) => {
      const body = JSON.stringify({ action: "opened", repository: { full_name: repository } });
      return new Request("https://worker.example/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issue_comment",
          "x-github-delivery": delivery,
          "x-hub-signature-256": await sign(body),
        },
        body,
      });
    };
    const other = await handleGithub(await request(fresh(), "owner/two"), broken as unknown as Env);
    expect(other.status).toBe(503);
    const unnamed = await handleGithub(await request(fresh(), "owner/two"), {
      ...broken,
      GITHUB_REPOSITORY: "",
    } as unknown as Env);
    expect(unnamed.status, "名前を置かない配りも、名前の無いオーケストレーターに入れない").toBe(
      503,
    );
    const mine = await handleGithub(
      await request(fresh(), env.GITHUB_REPOSITORY),
      broken as unknown as Env,
    );
    expect(mine.status).toBe(200);
  });
});

describe("App の Webhook で届いた、よそのアカウントのリポジトリの出来事", () => {
  afterEach(() => forgetReadTokens());

  const ownedByApp = () => {
    const asked: string[] = [];
    const fetcher = ((input: RequestInfo | URL) => {
      asked.push(new URL(String(input)).pathname);
      return Promise.resolve(Response.json({ owner: { login: "App-Owner" } }));
    }) as typeof fetch;
    return { asked, fetcher };
  };
  const down = (() => Promise.resolve(new Response(null, { status: 500 }))) as typeof fetch;

  const deliver = async (
    repository: string,
    fetcher: typeof fetch,
    { own = env.GITHUB_REPOSITORY, app = true }: { own?: string; app?: boolean } = {},
  ) => {
    const delivery = fresh();
    const body = JSON.stringify({
      action: "labeled",
      issue: { number: 7, title: "題", labels: [{ name: "next:implement" }] },
      label: { name: "next:implement" },
      sender: { login: "someone" },
      repository: { full_name: repository },
      ...(app ? { installation: { id: 1 } } : {}),
    });
    const response = await handleGithub(
      new Request("https://worker.example/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issues",
          "x-github-delivery": delivery,
          "x-hub-signature-256": await sign(body),
        },
        body,
      }),
      {
        ...env,
        GITHUB_REPOSITORY: own,
        GITHUB_APP_ID: "42",
        GITHUB_APP_PRIVATE_KEY: await testAppPem(),
      } as unknown as Env,
      fetcher,
    );
    return { delivery, status: response.status, body: await response.json() };
  };

  it("台帳に行があっても、D1 にもオーケストレーターにも渡さない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const repository = `stranger/${fresh()}`;
    await insert(repository, "live");
    for (const own of [env.GITHUB_REPOSITORY, ""]) {
      const got = await deliver(repository, ownedByApp().fetcher, { own });
      expect(got).toMatchObject({ status: 200, body: { stored: false, unwatched: true } });
      expect(await stored(got.delivery)).toBeNull();
      expect(await received(repository, got.delivery)).toBe(0);
      expect(await received("main", got.delivery)).toBe(0);
    }
  });

  it("リポジトリの名前を置かず、台帳も空の配りでも受けない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const got = await deliver("stranger/repo", ownedByApp().fetcher, { own: "" });
    expect(got.body).toEqual({ stored: false, unwatched: true });
    expect(await stored(got.delivery)).toBeNull();
  });

  it("環境変数の持ち主と App の持ち主が違う配りで、どちらのアカウントの出来事も処理する", async () => {
    const [mine, apps] = [`test-owner/${fresh()}`, `app-owner/${fresh()}`];
    await insert(mine, "shadow");
    await insert(apps, "shadow");
    const api = ownedByApp();
    const first = await deliver(mine.toUpperCase(), api.fetcher);
    expect(first.body).toEqual({ stored: true });
    expect(await received(mine, first.delivery)).toBe(1);
    expect(api.asked, "環境変数の持ち主と同じなら GitHub を呼ばない").toEqual([]);
    const second = await deliver(apps, api.fetcher);
    expect(second.body).toEqual({ stored: true });
    expect(await received(apps, second.delivery)).toBe(1);
    expect(api.asked).toEqual(["/app"]);
  });

  it("App の持ち主を読まないと決められず、読めなければ、記録せずに 503 を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const repository = `app-owner/${fresh()}`;
    await insert(repository, "live");
    const got = await deliver(repository, down);
    expect(got.status).toBe(503);
    expect(await stored(got.delivery)).toBeNull();
    expect(await received(repository, got.delivery)).toBe(0);
  });

  it("installation の無い出来事（リポジトリの Webhook）は、持ち主を確かめずに台帳で決める", async () => {
    const repository = `stranger/${fresh()}`;
    await insert(repository, "shadow");
    const got = await deliver(repository, down, { app: false });
    expect(got.body).toEqual({ stored: true });
    expect(await received(repository, got.delivery)).toBe(1);
  });
});
