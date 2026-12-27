/**
 * POST /github が、出来事のリポジトリでオーケストレーターを選ぶ（src/ingest/ingest.ts の scopeOfEvent）
 */
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";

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
    const { handleGithub } = await import("../../src/ingest/ingest.ts");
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
    const { handleGithub } = await import("../../src/ingest/ingest.ts");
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
