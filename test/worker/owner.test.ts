import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AI_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import worker from "../../src/index.ts";
import { Factory } from "./support/factory.ts";
import { GO, label, openPull, poke, SHA } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const BASE = "https://worker.example";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 合図から実装の回 1 を起動する（まだ取られていない）。オーケストレーターは試験ごとに別のもの */
async function seed(issue: number): Promise<Factory> {
  const f = await Factory.create("live");
  await label(f, issue, GO);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "implement-wait", run: 1 });
  return f;
}

/** 取った回 1 が生存を送らずに期限切れになり、回 2 を出し直す（まだ取られていない） */
async function reissue(f: Factory, issue: number): Promise<void> {
  await f.advance(AI_DEADLINE_MS);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ turn: "ai", run: 2 });
}

/** Worker の入り口を呼び、waitUntil（断った記録の書き込み）が終わるまで待つ。f を渡すと試験のオーケストレーターに向ける */
async function call(
  path: string,
  body: unknown,
  headers: Record<string, string>,
  f: Factory | null = null,
) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }) as Request<unknown, IncomingRequestCfProperties>,
    f === null ? env : f.workerEnv(),
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
const KEY = () => ({ "x-factory-claim-key": env.ROUTINE_CLAIM_KEY });

async function claim(f: Factory, issue: number, run: number, sessionId: string): Promise<string> {
  const r = await call("/claim", { issue, run, session_id: sessionId }, KEY(), f);
  const body = await r.json<{ claimed: boolean; token: string }>();
  expect(body.claimed).toBe(true);
  await f.settle();
  return body.token;
}
async function owner(body: unknown, f: Factory | null = null): Promise<string> {
  const r = await call("/owner", body, KEY(), f);
  expect(r.status).toBe(200);
  return (await r.json<{ owner: string }>()).owner;
}

describe("POST /owner（古い回のセッションに降りさせるフックが聞く口）", () => {
  it("回を取ったセッションは current。出し直した後の前のセッションは stale、新しいセッションは current", async () => {
    const f = await seed(6501);
    await claim(f, 6501, 1, "session-6501-a");
    expect(await owner({ session_id: "session-6501-a" }, f)).toBe("current");

    // 生存が無いまま期限切れになり、回 2 を出し直した（まだ取られていない）
    await reissue(f, 6501);
    expect(await owner({ session_id: "session-6501-a" }, f)).toBe("stale");
    await claim(f, 6501, 2, "session-6501-b");
    expect(await owner({ session_id: "session-6501-a" }, f)).toBe("stale");
    expect(await owner({ session_id: "session-6501-b" }, f)).toBe("current");
  });

  it("/done の前に PR を開いてレビュー待ちになっても、/done の前は current。/done の後は stale", async () => {
    const f = await seed(6502);
    const token = await claim(f, 6502, 1, "session-6502");
    openPull(f, 6502, SHA(6502));
    await poke(f, 6502);
    await f.settle();
    expect(await f.planOf(6502)).toMatchObject({ phase: "review-wait" });
    expect(await owner({ session_id: "session-6502" }, f)).toBe("current");
    const done = await call(
      "/done",
      { issue: 6502, run: 1, outcome: "pr-created" },
      { "x-factory-done-token": token },
      f,
    );
    expect(done.status).toBe(200);
    expect(await owner({ session_id: "session-6502" }, f)).toBe("stale");
  });

  it("人が止めて人待ちになった後は stale（回が同じでも）", async () => {
    const f = await seed(6503);
    await claim(f, 6503, 1, "session-6503");
    f.github.addLabel(6503, "state:needs-help");
    await poke(f, 6503);
    await f.settle();
    expect(await f.planOf(6503)).toMatchObject({ phase: "human-wait", wait: "human", run: null });
    expect(await owner({ session_id: "session-6503" }, f)).toBe("stale");
  });

  it("名乗っていないセッションは unknown。環境変数の ID のほうで名乗っていれば、そちらで引く", async () => {
    const f = await seed(6504);
    expect(await owner({ session_id: "never-claimed-6504" }, f)).toBe("unknown");
    await claim(f, 6504, 1, "env-session-6504");
    expect(
      await owner({ session_id: "hook-session-6504", env_session_id: "env-session-6504" }, f),
    ).toBe("current");
    await reissue(f, 6504);
    expect(
      await owner({ session_id: "hook-session-6504", env_session_id: "env-session-6504" }, f),
    ).toBe("stale");
  });

  it("読むだけで、番を動かさない", async () => {
    const f = await seed(6505);
    await claim(f, 6505, 1, "session-6505");
    const before = await f.stub.planSnapshot();
    const alarm = await f.alarmAt();
    await owner({ session_id: "session-6505" }, f);
    await owner({ session_id: "unknown-6505" }, f);
    expect(await f.stub.planSnapshot()).toEqual(before);
    expect(await f.alarmAt(), "見直しも積まない").toBe(alarm);
  });

  it("鍵が無い・違うと 401 で、断った記録が口 owner に残る。鍵を応答に出さない", async () => {
    await env.DB.prepare("DELETE FROM rejected_requests WHERE port = 'owner'").run();
    const body = { session_id: "session-6506" };
    expect((await call("/owner", body, {})).status).toBe(401);
    const wrong = await call("/owner", body, { "x-factory-claim-key": "wrong-key" });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).not.toContain(env.ROUTINE_CLAIM_KEY);
    // 別の口の鍵（/done の合言葉のヘッダ）では通さない
    const other = await call("/owner", body, { "x-factory-done-token": env.ROUTINE_CLAIM_KEY });
    expect(other.status).toBe(401);
    const rows = await env.DB.prepare(
      `SELECT port, method, status, reason, key_kind, count FROM rejected_requests
       WHERE port = 'owner' ORDER BY reason, key_kind`,
    ).all();
    expect(rows.results).toEqual([
      {
        port: "owner",
        method: "POST",
        status: 401,
        reason: "bad-key",
        key_kind: "header",
        count: 1,
      },
      { port: "owner", method: "POST", status: 401, reason: "no-key", key_kind: "none", count: 2 },
    ]);
  });

  it("本文の形が合わなければ 400。GET は 405", async () => {
    for (const body of ["{", {}, { session_id: "a b" }, { session_id: "s", env_session_id: 7 }]) {
      expect((await call("/owner", body, KEY())).status, JSON.stringify(body)).toBe(400);
    }
    const ctx = createExecutionContext();
    const get = await worker.fetch(
      new Request(`${BASE}/owner`) as Request<unknown, IncomingRequestCfProperties>,
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(get.status).toBe(405);
  });
});

describe("POST /owner を、/claim が返した回ごとの札で聞く", () => {
  const byToken = (f: Factory, issue: number, run: number, token: string) =>
    call(
      "/owner",
      { session_id: "hook-session", issue, run },
      { "x-factory-done-token": token },
      f,
    );

  it("札が合えば、その回が今の回かを答える（出し直した後は stale）。合言葉は要らない", async () => {
    const f = await seed(6511);
    const token = await claim(f, 6511, 1, "session-6511");
    const current = await byToken(f, 6511, 1, token);
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual({ owner: "current" });
    await reissue(f, 6511);
    expect(await (await byToken(f, 6511, 1, token)).json()).toEqual({ owner: "stale" });
  });

  it("札が別の回・別の Issue のもの・知らない札なら 401", async () => {
    const f = await seed(6512);
    const token = await claim(f, 6512, 1, "session-6512");
    expect((await byToken(f, 6512, 2, token)).status).toBe(401);
    expect((await byToken(f, 6513, 1, token)).status).toBe(401);
    expect((await byToken(f, 6512, 1, "not-a-run-token")).status).toBe(401);
  });
});
