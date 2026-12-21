/**
 * リポジトリの頭の付いた受け口（`/r/<owner>/<name>/...`。src/index.ts の scopeOfRoute）
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

const BASE = "https://worker.example";

const insert = (repository: string, mode: string) =>
  env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, '{}', 0)",
  )
    .bind(repository, mode)
    .run();

const fresh = () => `route-${crypto.randomUUID()}`;

const signal = (session: string) => ({
  kind: "alive",
  session_id: session,
  hook: "PostToolUse",
  tool: "Bash",
  at: new Date().toISOString(),
});

const postSignal = (prefix: string, session: string) =>
  exports.default.fetch(`${BASE}${prefix}/signal`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-factory-signal-key": env.SIGNAL_KEY },
    body: JSON.stringify(signal(session)),
  });

const signalRepository = async (session: string) =>
  (
    await env.DB.prepare("SELECT repository FROM session_signals WHERE session_id = ?")
      .bind(session)
      .first<{ repository: string }>()
  )?.repository;

const claim = (prefix: string, body: unknown) =>
  exports.default.fetch(`${BASE}${prefix}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-factory-claim-key": env.ROUTINE_CLAIM_KEY },
    body: JSON.stringify(body),
  });

afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM repositories");
});

describe("リポジトリの頭の付いた受け口", () => {
  it("台帳のリポジトリの頭なら、そのリポジトリのものとして受ける", async () => {
    const repository = `owner/${fresh()}`;
    await insert(repository, "shadow");
    const [mine, theirs] = [fresh(), fresh()];
    expect((await postSignal("", mine)).status).toBe(200);
    expect((await postSignal(`/r/${repository}`, theirs)).status).toBe(200);
    expect(await signalRepository(mine)).toBe(env.GITHUB_REPOSITORY);
    expect(await signalRepository(theirs)).toBe(repository);
  });

  it("台帳に無いリポジトリの頭は、知らないパスと同じに断る（断った記録は環境変数のリポジトリに残す）", async () => {
    const session = fresh();
    const response = await postSignal("/r/other/unwatched", session);
    expect(response.status).toBe(404);
    expect(await signalRepository(session)).toBeUndefined();
    await vi.waitFor(async () => {
      const row = await env.DB.prepare(
        "SELECT port FROM rejected_requests WHERE repository = ? AND reason = 'not-found' AND port = 'signal'",
      )
        .bind(env.GITHUB_REPOSITORY)
        .first();
      expect(row, "口の名前は、頭を外したパスで決める").not.toBeNull();
    });
  });

  it("リポジトリを本文で決める口・リポジトリに付かない口は、頭を受けない", async () => {
    const repository = `owner/${fresh()}`;
    await insert(repository, "shadow");
    for (const path of ["/github", "/slack"]) {
      const response = await exports.default.fetch(`${BASE}/r/${repository}${path}`, {
        method: "POST",
        body: "{}",
      });
      expect(response.status, path).toBe(404);
    }
    expect((await exports.default.fetch(`${BASE}/r/${repository}/health`)).status).toBe(404);
  });

  it("止めたリポジトリの `/claim` は取らせず、ほかのリポジトリの `/claim` は止めない", async () => {
    const repository = `owner/${fresh()}`;
    await insert(repository, "paused");
    const paused = await claim(`/r/${repository}`, { issue: 1, run: 1 });
    expect(await paused.json()).toEqual({ claimed: false, action: "exit" });
  });

  it("環境変数のリポジトリに行があれば、頭の無い受け口も行の動かし方で受ける", async () => {
    await insert(env.GITHUB_REPOSITORY, "paused");
    const session = fresh();
    expect((await postSignal("", session)).status).toBe(200);
    expect(await signalRepository(session)).toBe(env.GITHUB_REPOSITORY);
    const response = await claim("", { issue: 1, run: 1 });
    expect(await response.json()).toEqual({ claimed: false, action: "exit" });
  });
});
