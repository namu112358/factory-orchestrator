import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { AI_DEADLINE_MS } from "../../src/core/rules.ts";
import { DIRECTOR_NAME } from "../../src/director.ts";
import { handleClaim } from "../../src/routine.ts";

const main = () => env.DIRECTOR.getByName(DIRECTOR_NAME);

/** 指揮 main に、関門を通った直後（AI の番・回 run・まだ取られていない）の Issue を置く */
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
const stateOf = async (issue: number) => (await main().snapshot()).find((s) => s.issue === issue);

const post = (path: string, body: unknown, auth: string | null) =>
  exports.default.fetch(`https://worker.example${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(auth === null ? {} : { authorization: `Bearer ${auth}` }),
    },
    body: JSON.stringify(body),
  });
const claim = (issue: number, run: number, key: string | null = env.ROUTINE_CLAIM_KEY) =>
  post("/claim", { issue, run }, key);
const done = (issue: number, run: number, outcome: string, token: string | null) =>
  post("/done", { issue, run, outcome }, token);

type Claimed = { claimed: true; action: string; job: string; token: string; done_url: string };

async function claimToken(issue: number, run: number): Promise<string> {
  const response = await claim(issue, run);
  const body = await response.json<Claimed>();
  expect(body.claimed).toBe(true);
  return body.token;
}

describe("POST /claim", () => {
  it("2 つが同時に呼んでも、取れるのは 1 つだけ。取れた方に仕事の中身と合言葉を返す", async () => {
    await seed(4001);
    const responses = await Promise.all([claim(4001, 1), claim(4001, 1)]);
    const bodies = await Promise.all(responses.map((r) => r.json<Record<string, unknown>>()));
    expect(responses.map((r) => r.status)).toEqual([200, 200]);

    const won = bodies.filter((b) => b.claimed === true);
    const lost = bodies.filter((b) => b.claimed === false);
    expect(won).toHaveLength(1);
    expect(lost).toEqual([{ claimed: false, action: "exit" }]);
    expect(won[0]).toMatchObject({
      action: "work",
      issue: 4001,
      run: 1,
      job: "implement",
      done_url: "https://worker.example/done",
    });
    expect(won[0].token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await stateOf(4001)).toMatchObject({ turn: "ai", claimed: true });
    expect((await stateOf(4001))?.deadline).toBeGreaterThan(Date.now() + AI_DEADLINE_MS - 60_000);

    const stored = await runInDurableObject(main(), (_i, state) =>
      state.storage.sql.exec("SELECT token_hash FROM claims WHERE issue = 4001").one(),
    );
    expect(stored.token_hash, "合言葉そのものは持たず、ハッシュだけを持つ").not.toBe(won[0].token);
    expect(stored.token_hash).toMatch(/^[0-9a-f]{64}$/);
    const logged = await env.DB.prepare(
      "SELECT run, job, claimed FROM routine_claims WHERE issue = ? ORDER BY claimed DESC",
    )
      .bind(4001)
      .all();
    expect(logged.results, "取れなかった呼び出しも D1 に残す").toEqual([
      { run: 1, job: "implement", claimed: 1 },
      { run: 1, job: null, claimed: 0 },
    ]);
  });

  it("古い回・新しすぎる回・番の無い Issue は「何もせずに終える」", async () => {
    await seed(4002, 2);
    for (const [issue, run] of [
      [4002, 1],
      [4002, 3],
      [4999, 1],
    ]) {
      expect(await (await claim(issue, run)).json()).toEqual({ claimed: false, action: "exit" });
    }
  });

  it("外の番（レビューの起こし直し）も、回ごとに先の 1 つだけが取れる", async () => {
    await seed(4003, 2, "outside");
    const first = await (await claim(4003, 2)).json<Claimed>();
    expect(first).toMatchObject({ claimed: true, job: "rereview" });
    expect(await (await claim(4003, 2)).json()).toEqual({ claimed: false, action: "exit" });
  });

  it("鍵が合わない・無いときは 401。鍵が空で置かれていれば、空の鍵でも通さない", async () => {
    await seed(4004);
    for (const key of ["wrong-key", "", env.SIGNAL_KEY, null]) {
      expect((await claim(4004, 1, key)).status, `鍵 ${key}`).toBe(401);
    }
    const response = await handleClaim(
      new Request("https://worker.example/claim", {
        method: "POST",
        headers: { authorization: "Bearer " },
        body: JSON.stringify({ issue: 4004, run: 1 }),
      }),
      { ...env, ROUTINE_CLAIM_KEY: "" } as Env,
    );
    expect(response.status).toBe(401);
    expect((await stateOf(4004))?.claimed, "回は取られていない").toBe(false);
  });

  it("本文の形が合わなければ 400", async () => {
    expect((await post("/claim", { issue: "7", run: 1 }, env.ROUTINE_CLAIM_KEY)).status).toBe(400);
  });
});

describe("POST /done", () => {
  it("合言葉が合えば終わり方を指揮に渡す。同じ /done を 2 回受けても、答えも状態も同じ", async () => {
    await seed(4101);
    const token = await claimToken(4101, 1);

    const first = await done(4101, 1, "pr-created", token);
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body).toEqual({ done: true, issue: 4101, run: 1, outcome: "pr-created" });
    const after = await stateOf(4101);
    expect(after?.turn, "外の番").toBe("outside");

    const second = await done(4101, 1, "pr-created", token);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(body);
    expect(await stateOf(4101)).toEqual(after);

    const other = await done(4101, 1, "failed", token);
    expect(other.status, "前と違う終わり方は断る").toBe(409);
    expect(await stateOf(4101)).toEqual(after);
    const logged = await env.DB.prepare(
      "SELECT run, outcome, result FROM routine_dones WHERE issue = ? ORDER BY received_at, rowid",
    )
      .bind(4101)
      .all();
    expect(logged.results, "合言葉が合った /done を 1 回ずつ D1 に残す").toEqual([
      { run: 1, outcome: "pr-created", result: "accepted" },
      { run: 1, outcome: "pr-created", result: "duplicate" },
      { run: 1, outcome: "failed", result: "conflict" },
    ]);
  });

  it("確認事項で止まった: 人の番にして status:blocked-question を写す（影なので記録だけ）", async () => {
    await seed(4102);
    const token = await claimToken(4102, 1);
    expect((await done(4102, 1, "blocked", token)).status).toBe(200);
    expect((await stateOf(4102))?.turn).toBe("human");
    const rows = await env.DB.prepare(
      "SELECT label_add, shadow, reason FROM director_actions WHERE issue = ? ORDER BY at, rowid",
    )
      .bind(4102)
      .all();
    expect(rows.results.at(-1)).toEqual({
      label_add: '["status:blocked-question"]',
      shadow: 1,
      reason: "done:blocked",
    });
  });

  it("違う合言葉・合言葉が無いときは 401 で、何も変えない", async () => {
    await seed(4103);
    const token = await claimToken(4103, 1);
    const before = await stateOf(4103);
    const flipped = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    for (const wrong of [flipped, "x", env.ROUTINE_CLAIM_KEY, null]) {
      expect((await done(4103, 1, "failed", wrong)).status).toBe(401);
    }
    expect(await stateOf(4103)).toEqual(before);
  });

  it("古い合言葉（出し直しで回が進んだ後）は断る。新しい回に古い合言葉を使っても通らない", async () => {
    await seed(4104);
    const old = await claimToken(4104, 1);
    // 期限切れで出し直した後の形（回 2・まだ取られていない）
    await runInDurableObject(main(), (_i, state) => {
      state.storage.sql.exec("UPDATE issues SET run = 2, claimed = 0 WHERE issue = 4104");
    });
    const stale = await done(4104, 1, "failed", old);
    expect(stale.status, "回が古い").toBe(409);
    expect(
      await env.DB.prepare("SELECT result FROM routine_dones WHERE issue = ?").bind(4104).first(),
    ).toEqual({ result: "stale" });

    const fresh = await claimToken(4104, 2);
    expect((await done(4104, 2, "failed", old)).status, "古い合言葉は新しい回に効かない").toBe(401);
    expect((await stateOf(4104))?.turn).toBe("ai");
    expect((await done(4104, 2, "failed", fresh)).status).toBe(200);
    expect((await stateOf(4104))?.turn).toBe("human");
  });

  it("本文の形が合わなければ 400", async () => {
    expect((await done(4105, 1, "merged", "token")).status).toBe(400);
  });

  it("/claim・/done が作る出来事は、Issue ごとの最後の時刻（古い出来事の決まり）より前でも捨てられない", async () => {
    await seed(4106);
    // GitHub の出来事の時刻が指揮の時計より進んでいる形（最後の時刻を 1 時間先にする）
    await runInDurableObject(main(), (_i, state) => {
      state.storage.sql.exec(
        "INSERT INTO issue_clock (issue, last_at) VALUES (4106, ?)",
        Date.now() + 3_600_000,
      );
    });
    const token = await claimToken(4106, 1);
    expect((await stateOf(4106))?.claimed, "回を取れる").toBe(true);
    expect((await done(4106, 1, "blocked", token)).status).toBe(200);
    expect((await stateOf(4106))?.turn, "終わりも受ける").toBe("human");
    const stale = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM director_stale_events WHERE issue = ?",
    )
      .bind(4106)
      .first<{ n: number }>();
    expect(stale?.n, "古い出来事として残らない").toBe(0);
  });
});
