/**
 * 判定用の Routine での、PR の危なさの判定（src/dispatch/ask-routine.ts・ask-endpoints.ts）。セッションは、このテストが演じる
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleAskClaim, handleAskDone, handleAskFile } from "../../src/dispatch/ask-endpoints.ts";
import { clearRecords } from "./support/factory.ts";
import {
  BASE,
  type Json,
  NOW,
  REPO,
  riskEnv,
  riskRows,
  runRisk,
  SHA,
  world,
} from "./support/risk-world.ts";
import { newKey, storeAskRoutine, storeClaudeKeys, STORED_TOKEN } from "./support/stored-port.ts";

const DEADLINE = 20 * 60;
const later = NOW + DEADLINE * 1000;
const DONE = { acked: true, retried: null };
type World = ReturnType<typeof world>;

let key: Awaited<ReturnType<typeof newKey>>;
const run = (w: World, given: Parameters<typeof runRisk>[2] = {}) =>
  runRisk(w, key.privateJwk, given);

const startOf = (w: World): Json => JSON.parse(w.fired().at(-1)?.body["text"]) as Json;

/** 起動したセッションとして呼ぶ */
async function call(
  w: World,
  handle: typeof handleAskClaim,
  { now = NOW + 1, token, over = {}, ...body }: Json = {},
): Promise<{ status: number; body: Json }> {
  const start = startOf(w);
  const request = new Request("https://worker.example/ask", {
    method: "POST",
    headers: { "x-factory-claim-token": token ?? start["claim_token"] },
    body: JSON.stringify({ ask: start["ask"], ...body }),
  });
  const deps = { fetch: w.fetch, now: () => now };
  const response = await handle(request, riskEnv(key.privateJwk, over), deps);
  return { status: response.status, body: await response.json<Json>() };
}

const answer = { risk: "minor", reasons: ["文だけの変更"] };
const asks = async () => (await env.DB.prepare("SELECT * FROM routine_asks").all()).results;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await clearRecords();
  key = await newKey();
  await storeAskRoutine(key.publicJwk, "acme");
  await storeClaudeKeys(key.publicJwk, "acme", "sk-ant-test-first-AAAA");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM claude_keys; DELETE FROM ask_routines");
});

describe("判定用の Routine での判定", () => {
  it("起動して材料を渡し、答えを残す。Claude API には聞かない", async () => {
    const w = world({ files: { "src/b.ts": "b の中身" } });
    expect(await run(w)).toEqual({ acked: false, retried: DEADLINE });
    expect(w.fired()[0]?.key).toBe(`Bearer ${STORED_TOKEN}`);
    expect(startOf(w)).toEqual({
      ask: expect.any(String),
      repository: REPO,
      claim_url: new URL("/ask/claim", env.WORKER_PUBLIC_URL).href,
      claim_token: expect.stringMatching(/^[\w-]{43}$/u),
    });
    expect(await riskRows()).toMatchObject([{ result: "waiting", level: null }]);

    const { body } = await call(w, handleAskClaim);
    expect(body).toMatchObject({
      claimed: true,
      material: { pull: { number: 7, body: "Closes #3" }, diff: "差分の中身" },
      done_url: new URL("/ask/done", env.WORKER_PUBLIC_URL).href,
    });
    expect(body["guide"]).toContain("基準の文");

    expect((await call(w, handleAskFile, { path: "src/b.ts" })).body).toEqual({
      content: "b の中身",
    });
    const read = w.calls.filter((c) => c.url.pathname.endsWith("b.ts"));
    expect(read.map((c) => c.url.search)).toEqual([`?ref=${BASE}`]);
    expect((await call(w, handleAskFile, { path: "../x" })).body).toEqual({
      problem: "パスの形が合わない",
    });

    expect((await call(w, handleAskDone, { answer: { risk: "moderate" } })).status).toBe(400);
    expect(await call(w, handleAskDone, { answer })).toEqual({ status: 200, body: { done: true } });
    expect(await riskRows()).toMatchObject([
      { result: "judged", level: "minor", source: "routine", reads: 1, runs: 0 },
    ]);
    const again = { ...answer, risk: "critical" };
    expect((await call(w, handleAskDone, { answer: again })).status, "送り直しは通す").toBe(200);
    expect(await riskRows()).toMatchObject([{ level: "minor" }]);

    expect(await run(w, { attempts: 2, now: later })).toEqual(DONE);
    expect(w.asked()).toEqual([]);
    expect(w.fired()).toHaveLength(1);
  });

  it("持ち主のいるファイルを変えるなら、Routine の minor も moderate にする", async () => {
    const w = world({ files: { ".github/CODEOWNERS": "/src/ @acme/ops" } });
    await run(w);
    await call(w, handleAskClaim);
    await call(w, handleAskDone, { answer });
    expect(await riskRows()).toMatchObject([{ level: "moderate", source: "routine" }]);
  });

  it.each([
    ["上限", () => Response.json({}, { status: 429 }), 429],
    [
      "届かない",
      () => {
        throw new TypeError("network");
      },
      null,
    ],
  ])("起動できなければ（%s）、すぐに Claude API で判定する", async (_, fire, status) => {
    const w = world({ fire });
    expect(await run(w)).toEqual(DONE);
    expect(await riskRows()).toMatchObject([{ result: "judged", source: "claude" }]);
    expect(await asks()).toMatchObject([{ state: "failed", http_status: status }]);
    expect((await call(w, handleAskClaim)).status, "できていたセッションの札も効かない").toBe(401);
  });

  it("1 つめの Routine が起動しなければ、2 つめで起動する", async () => {
    await storeAskRoutine(key.publicJwk, "acme", 1);
    let nth = 0;
    const w = world({ fire: () => Response.json({}, { status: nth++ === 0 ? 429 : 200 }) });
    expect((await run(w)).retried).toBe(DEADLINE);
    expect(w.fired()).toHaveLength(2);
  });

  it("期限までに答えが無ければ Claude API で判定し、遅れた答えは受けない", async () => {
    const w = world();
    await run(w);
    await call(w, handleAskClaim);
    expect(await run(w), "重なった依頼は待たない").toEqual(DONE);
    expect(await run(w, { attempts: 2, now: NOW + 60_000 })).toEqual({
      acked: false,
      retried: DEADLINE - 60,
    });
    expect(w.asked()).toEqual([]);
    expect(await run(w, { attempts: 3, now: later })).toEqual(DONE);
    expect(w.fired()).toHaveLength(1);
    const late = { ...answer, risk: "critical" };
    expect((await call(w, handleAskDone, { answer: late, now: later })).status).toBe(401);
    expect(await riskRows()).toMatchObject([{ level: "minor", source: "claude" }]);
  });
});

describe("キーに回せない・Routine に頼まないとき", () => {
  it("キーが無ければ、間を空けて 3 回まで起動し、駄目なら理由を残す", async () => {
    await env.DB.exec("DELETE FROM claude_keys");
    const w = world({ fire: () => Response.json({}, { status: 429 }) });
    expect((await run(w)).retried).toBe(10 * 60);
    expect((await run(w, { attempts: 2, now: NOW + 600_000 })).retried).toBe(60 * 60);
    expect(await run(w, { attempts: 3, now: NOW + 4_200_000 })).toEqual(DONE);
    expect(w.fired()).toHaveLength(3);
    expect(await riskRows()).toMatchObject([{ result: "gave-up", level: null }]);
  });

  it("キーが無く、起動したのに答えが無ければ、期限のたびに起動し直し、3 回で理由を残す", async () => {
    await env.DB.exec("DELETE FROM claude_keys");
    const w = world();
    const at = (n: number) => ({ attempts: n + 1, now: NOW + n * DEADLINE * 1000 });
    for (const n of [0, 1, 2]) {
      expect((await run(w, at(n))).retried).toBe(DEADLINE);
      expect(w.fired()).toHaveLength(n + 1);
      expect(await riskRows()).toMatchObject([{ result: "waiting" }]);
    }
    expect(await run(w, at(3))).toEqual(DONE);
    expect(w.fired()).toHaveLength(3);
    expect(await riskRows()).toMatchObject([{ result: "gave-up", level: null }]);
  });

  it("キーがどれも休んでいれば、起動の 1 回の失敗では終わらず、起動し直す", async () => {
    await env.DB.prepare("UPDATE claude_keys SET rest_until = ?")
      .bind(NOW + 86_400_000)
      .run();
    const w = world({ fire: () => Response.json({}, { status: 429 }) });
    expect((await run(w)).retried).toBe(10 * 60);
    expect((await run(w, { attempts: 2, now: NOW + 600_000 })).retried).toBe(60 * 60);
    expect(await run(w, { attempts: 3, now: NOW + 4_200_000 })).toEqual(DONE);
    expect(w.fired()).toHaveLength(3);
    expect(await riskRows()).toMatchObject([{ result: "judged", source: "claude" }]);
  });

  it("受け直しを使い切っていれば、Routine を待たずにキーで判定する", async () => {
    const w = world();
    expect(await run(w, { attempts: 10 })).toEqual(DONE);
    expect(w.fired()).toEqual([]);
    expect(await riskRows()).toMatchObject([{ result: "judged", source: "claude" }]);
  });

  it("fork からの PR では Routine を起動せず、キーがあればキーで判定する", async () => {
    const head = { ref: "dev/x", sha: SHA, repo: { full_name: "someone/app" } };
    const w = world({ pull: { head } });
    expect(await run(w)).toEqual(DONE);
    expect(await riskRows()).toMatchObject([{ source: "claude" }]);
    await env.DB.exec("DELETE FROM claude_keys; DELETE FROM pull_risk_runs");
    expect(await run(w)).toEqual(DONE);
    expect(w.fired()).toEqual([]);
    expect(await riskRows()).toEqual([]);
  });

  it("先へ進んだ PR の材料は渡さず、合わない札・取る前の答え・止め札は断る", async () => {
    const w = world();
    await run(w);
    expect((await call(w, handleAskClaim, { token: "x".repeat(43) })).status).toBe(401);
    expect((await call(w, handleAskDone, { answer })).status).toBe(409);
    expect((await call(w, handleAskClaim, { over: { DIRECTOR_MODE: "paused" } })).status).toBe(409);
    expect(
      (await call(w, handleAskClaim, { over: { GITHUB_REPOSITORY: "acme/other" } })).status,
    ).toBe(401);
    const start = w.fired();
    const moved = {
      ...world({ pull: { head: { ref: "dev/x", sha: "c".repeat(40) } } }),
      fired: () => start,
    };
    expect(await call(moved, handleAskClaim)).toEqual({ status: 200, body: { claimed: false } });
  });
});
