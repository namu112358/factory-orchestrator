import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { DIRECTOR_NAME } from "../../src/director.ts";

// push の前のレビューの結果（/done の任意の項目 prereview。Issue #68）
const main = () => env.DIRECTOR.getByName(DIRECTOR_NAME);

/** 指揮 main に、関門を通った直後（AI の番・回 1・まだ取られていない）の Issue を置く */
async function seed(issue: number) {
  await runInDurableObject(main(), (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO issues (issue, turn, deadline, expired, run, claimed, waiting_since)
       VALUES (?, 'ai', ?, 0, 1, 0, NULL)`,
      issue,
      Date.now() + 15 * 60_000,
    );
  });
}

const post = (path: string, body: unknown, header: Record<string, string>) =>
  exports.default.fetch(`https://worker.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...header },
    body: JSON.stringify(body),
  });

async function claimToken(issue: number): Promise<string> {
  const response = await post(
    "/claim",
    { issue, run: 1 },
    { "x-factory-claim-key": env.ROUTINE_CLAIM_KEY },
  );
  const body = await response.json<{ claimed: boolean; token: string }>();
  expect(body.claimed).toBe(true);
  return body.token;
}

const done = (issue: number, token: string, extra: Record<string, unknown> = {}) =>
  post(
    "/done",
    { issue, run: 1, outcome: "pr-created", ...extra },
    { "x-factory-done-token": token },
  );

const logged = (issue: number) =>
  env.DB.prepare(
    `SELECT result, prereview_rounds, prereview_rejections, prereview_result, prereview_blocking
     FROM routine_dones WHERE issue = ? ORDER BY received_at, rowid`,
  )
    .bind(issue)
    .all()
    .then((r) => r.results);

const none = {
  prereview_rounds: null,
  prereview_rejections: null,
  prereview_result: null,
  prereview_blocking: null,
};

describe("POST /done の prereview", () => {
  it("項目があれば 200 で受け、D1 に残す", async () => {
    await seed(6801);
    const token = await claimToken(6801);
    const response = await done(6801, token, {
      prereview: { rounds: 2, rejections: 1, result: "passed", blocking: 3 },
    });
    expect(response.status).toBe(200);
    expect(await response.json(), "答えは今までと同じ形").toEqual({
      done: true,
      issue: 6801,
      run: 1,
      outcome: "pr-created",
    });
    expect((await main().snapshot()).find((s) => s.issue === 6801)?.turn).toBe("outside");
    expect(await logged(6801)).toEqual([
      {
        result: "accepted",
        prereview_rounds: 2,
        prereview_rejections: 1,
        prereview_result: "passed",
        prereview_blocking: 3,
      },
    ]);
  });

  it("項目が無ければ 200 で受け、列は NULL のまま", async () => {
    await seed(6802);
    const token = await claimToken(6802);
    expect((await done(6802, token)).status).toBe(200);
    expect(await logged(6802)).toEqual([{ result: "accepted", ...none }]);
  });

  it("形の合わない値は捨てて 200 で受け、合う値だけを残す", async () => {
    await seed(6803);
    const token = await claimToken(6803);
    const response = await done(6803, token, {
      prereview: { rounds: 3, rejections: -1, result: "ok", blocking: 1.5, findings: ["本文"] },
    });
    expect(response.status).toBe(200);
    expect(await logged(6803)).toEqual([{ result: "accepted", ...none, prereview_rounds: 3 }]);
  });

  it("prereview がオブジェクトでなくても 200 で受け、何も残さない", async () => {
    await seed(6804);
    const token = await claimToken(6804);
    expect((await done(6804, token, { prereview: "passed" })).status).toBe(200);
    expect((await main().snapshot()).find((s) => s.issue === 6804)?.turn).toBe("outside");
    expect(await logged(6804)).toEqual([{ result: "accepted", ...none }]);
  });

  it("レビューを飛ばした・あきらめた結果も残す（2 回めの /done は duplicate として、その時の値で残す）", async () => {
    await seed(6805);
    const token = await claimToken(6805);
    const skipped = { rounds: 0, rejections: 0, result: "skipped", blocking: 0 };
    expect((await done(6805, token, { outcome: "blocked", prereview: skipped })).status).toBe(200);
    const gaveUp = { rounds: 3, rejections: 3, result: "gave-up", blocking: 7 };
    expect((await done(6805, token, { outcome: "blocked", prereview: gaveUp })).status).toBe(200);
    expect(await logged(6805)).toEqual([
      {
        result: "accepted",
        prereview_rounds: 0,
        prereview_rejections: 0,
        prereview_result: "skipped",
        prereview_blocking: 0,
      },
      {
        result: "duplicate",
        prereview_rounds: 3,
        prereview_rejections: 3,
        prereview_result: "gave-up",
        prereview_blocking: 7,
      },
    ]);
  });
});
