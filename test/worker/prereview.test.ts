import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordStatements } from "../../src/director/statements.ts";
import worker from "../../src/index.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { GO, label, openPull, SHA } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

// push の前のレビューの結果（/done の任意の項目 prereview）と、2 体で実装した回の結果（pair）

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

/** Worker の入り口を、試験のオーケストレーターに向けた env で呼ぶ */
async function post(f: Factory, path: string, body: unknown, header: Record<string, string>) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://worker.example${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...header },
      body: JSON.stringify(body),
    }) as Request<unknown, IncomingRequestCfProperties>,
    f.workerEnv(),
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function claimToken(f: Factory, issue: number): Promise<string> {
  const response = await post(
    f,
    "/claim",
    { issue, run: 1 },
    { "x-factory-claim-key": env.ROUTINE_CLAIM_KEY },
  );
  const body = await response.json<{ claimed: boolean; token: string }>();
  expect(body.claimed).toBe(true);
  return body.token;
}

const done = (f: Factory, issue: number, token: string, extra: Record<string, unknown> = {}) =>
  post(
    f,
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
    const f = await seed(6801);
    const token = await claimToken(f, 6801);
    openPull(f, 6801, SHA(6801));
    const response = await done(f, 6801, token, {
      prereview: { rounds: 2, rejections: 1, result: "passed", blocking: 3 },
    });
    expect(response.status).toBe(200);
    expect(await response.json(), "答えは今までと同じ形").toEqual({
      done: true,
      issue: 6801,
      run: 1,
      outcome: "pr-created",
    });
    await f.settle();
    expect(await f.planOf(6801)).toMatchObject({ phase: "review-wait", run: null });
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
    const f = await seed(6802);
    const token = await claimToken(f, 6802);
    expect((await done(f, 6802, token)).status).toBe(200);
    expect(await logged(6802)).toEqual([{ result: "accepted", ...none }]);
  });

  it("形の合わない値は捨てて 200 で受け、合う値だけを残す", async () => {
    const f = await seed(6803);
    const token = await claimToken(f, 6803);
    const response = await done(f, 6803, token, {
      prereview: { rounds: 3, rejections: -1, result: "ok", blocking: 1.5, findings: ["本文"] },
    });
    expect(response.status).toBe(200);
    expect(await logged(6803)).toEqual([{ result: "accepted", ...none, prereview_rounds: 3 }]);
  });

  it("prereview がオブジェクトでなくても 200 で受け、何も残さない", async () => {
    const f = await seed(6804);
    const token = await claimToken(f, 6804);
    openPull(f, 6804, SHA(6804));
    expect((await done(f, 6804, token, { prereview: "passed" })).status).toBe(200);
    await f.settle();
    expect(await f.planOf(6804)).toMatchObject({ phase: "review-wait", run: null });
    expect(await logged(6804)).toEqual([{ result: "accepted", ...none }]);
  });

  it("レビューを飛ばした・あきらめた結果も残す（2 回めの /done は duplicate として、その時の値で残す）", async () => {
    const f = await seed(6805);
    const token = await claimToken(f, 6805);
    const skipped = { rounds: 0, rejections: 0, result: "skipped", blocking: 0 };
    expect((await done(f, 6805, token, { outcome: "blocked", prereview: skipped })).status).toBe(
      200,
    );
    const gaveUp = { rounds: 3, rejections: 3, result: "gave-up", blocking: 7 };
    expect((await done(f, 6805, token, { outcome: "blocked", prereview: gaveUp })).status).toBe(
      200,
    );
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

describe("POST /done の pair", () => {
  const PAIR = { result: "picked", reason: "effort", minutes: 42 };
  const saved = () => rows("SELECT repository, issue, run, result, reason, minutes FROM pair_runs");

  /** 1 つの回に続けて送り、答えの状態を返す */
  async function send(issue: number, ...bodies: Record<string, unknown>[]) {
    const f = await seed(issue);
    const token = await claimToken(f, issue);
    const statuses: number[] = [];
    for (const body of bodies) statuses.push((await done(f, issue, token, body)).status);
    return statuses;
  }

  it("行が 1 つ残り、同じ /done を 2 回受けても増えず、変わらない", async () => {
    const other = { pair: { ...PAIR, result: "one-failed" } };
    expect(await send(6811, { pair: PAIR }, { pair: PAIR }, other)).toEqual([200, 200, 200]);
    expect(await saved()).toEqual([{ repository: FAKE_REPOSITORY, issue: 6811, run: 1, ...PAIR }]);
  });

  it("無い pair では行を残さず、受けた後の呼び直しの pair も残さない", async () => {
    expect(await send(6812, {}, { pair: PAIR })).toEqual([200, 200]);
    expect(await saved()).toEqual([]);
  });

  it("一部だけ合わなければその列を NULL に、result が合わなければ unreadable にして残す", async () => {
    expect(await send(6813, { pair: { ...PAIR, reason: "x", minutes: -1 } })).toEqual([200]);
    expect(await send(6816, { pair: { ...PAIR, result: "won" } })).toEqual([200]);
    const left = (result: string) => ({ result, reason: null, minutes: null });
    expect(await saved()).toMatchObject([left("picked"), left("unreadable")]);
  });

  it("pr-created のほかの終わり方と、断った /done の pair は残さない", async () => {
    const blocked = { outcome: "blocked", pair: "won" };
    expect(await send(6814, blocked, { pair: PAIR }, { pair: "won" })).toEqual([200, 409, 409]);
    expect(await saved()).toEqual([]);
  });

  it("送り待ちから同じ記録を 2 回書いても、行は増えない", async () => {
    const given = { issue: 6815, run: 1, pair: { result: "time-limit" }, at: 1 } as const;
    const accepted = { kind: "done", id: "d", outcome: "pr-created", result: "accepted" } as const;
    const record = { ...given, ...accepted };
    const write = () => env.DB.batch(recordStatements(env.DB, FAKE_REPOSITORY, record, false));
    await write();
    await write();
    expect(await saved()).toMatchObject([{ result: "time-limit", reason: null }]);
  });
});
