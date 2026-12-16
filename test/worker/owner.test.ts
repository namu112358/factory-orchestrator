import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { DIRECTOR_NAME } from "../../src/director.ts";
import worker from "../../src/index.ts";

const main = () => env.DIRECTOR.getByName(DIRECTOR_NAME);
const BASE = "https://worker.example";

/** 指揮 main に、関門を通った直後（番 turn・回 run・まだ取られていない）の Issue を置く */
async function seed(issue: number, run = 1, turn: "ai" | "outside" = "ai") {
  await runInDurableObject(main(), (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO issues (issue, turn, deadline, expired, run, claimed, waiting_since)
       VALUES (?, ?, ?, 0, ?, 0, NULL)`,
      issue,
      turn,
      Date.now() + 15 * 60_000,
      run,
    );
  });
}
const sqlOnMain = (query: string, ...args: (string | number)[]) =>
  runInDurableObject(main(), (_i, state) => {
    state.storage.sql.exec(query, ...args);
  });

/** Worker の入り口を呼び、waitUntil（断った記録の書き込み）が終わるまで待つ */
async function call(path: string, body: unknown, headers: Record<string, string>) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }) as Request<unknown, IncomingRequestCfProperties>,
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
const KEY = () => ({ "x-factory-claim-key": env.ROUTINE_CLAIM_KEY });

async function claim(issue: number, run: number, sessionId: string): Promise<string> {
  const r = await call("/claim", { issue, run, session_id: sessionId }, KEY());
  const body = await r.json<{ claimed: boolean; token: string }>();
  expect(body.claimed).toBe(true);
  return body.token;
}
async function owner(body: unknown): Promise<string> {
  const r = await call("/owner", body, KEY());
  expect(r.status).toBe(200);
  return (await r.json<{ owner: string }>()).owner;
}

describe("POST /owner（古い回のセッションに降りさせるフックが聞く口）", () => {
  it("回を取ったセッションは current。出し直した後の前のセッションは stale、新しいセッションは current", async () => {
    await seed(6501);
    await claim(6501, 1, "session-6501-a");
    expect(await owner({ session_id: "session-6501-a" })).toBe("current");

    // 期限切れで出し直した後の形（回 2・まだ取られていない）
    await sqlOnMain("UPDATE issues SET run = 2, claimed = 0, phase = NULL WHERE issue = 6501");
    expect(await owner({ session_id: "session-6501-a" })).toBe("stale");
    await claim(6501, 2, "session-6501-b");
    expect(await owner({ session_id: "session-6501-a" })).toBe("stale");
    expect(await owner({ session_id: "session-6501-b" })).toBe("current");
  });

  it("PR の出来事で外の番に移っても、/done の前は current。/done の後は stale", async () => {
    await seed(6502);
    const token = await claim(6502, 1, "session-6502");
    await sqlOnMain(
      "UPDATE issues SET turn = 'outside', claimed = 0, phase = NULL WHERE issue = 6502",
    );
    expect(await owner({ session_id: "session-6502" })).toBe("current");
    const done = await call(
      "/done",
      { issue: 6502, run: 1, outcome: "pr-created" },
      { "x-factory-done-token": token },
    );
    expect(done.status).toBe(200);
    expect(await owner({ session_id: "session-6502" })).toBe("stale");
  });

  it("人の番に戻った後は stale（回が同じでも）", async () => {
    await seed(6503);
    await claim(6503, 1, "session-6503");
    await sqlOnMain(
      "UPDATE issues SET turn = 'human', claimed = 0, deadline = NULL, phase = NULL WHERE issue = 6503",
    );
    expect(await owner({ session_id: "session-6503" })).toBe("stale");
  });

  it("名乗っていないセッションは unknown。環境変数の ID のほうで名乗っていれば、そちらで引く", async () => {
    expect(await owner({ session_id: "never-claimed-6504" })).toBe("unknown");
    await seed(6504);
    await claim(6504, 1, "env-session-6504");
    expect(
      await owner({ session_id: "hook-session-6504", env_session_id: "env-session-6504" }),
    ).toBe("current");
    await sqlOnMain("UPDATE issues SET run = 2, claimed = 0, phase = NULL WHERE issue = 6504");
    expect(
      await owner({ session_id: "hook-session-6504", env_session_id: "env-session-6504" }),
    ).toBe("stale");
  });

  it("読むだけで、番を動かさない", async () => {
    await seed(6505);
    await claim(6505, 1, "session-6505");
    const before = (await main().snapshot()).find((s) => s.issue === 6505);
    await owner({ session_id: "session-6505" });
    await owner({ session_id: "unknown-6505" });
    expect((await main().snapshot()).find((s) => s.issue === 6505)).toEqual(before);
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
