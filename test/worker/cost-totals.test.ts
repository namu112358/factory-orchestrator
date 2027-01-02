/**
 * 30 日たった利用記録の合計（src/reconcile/cost-totals.ts・migrations/20270101113730_otel_totals.sql）。
 * 合計に入れる前・入れた後・元の記録を消した後で、費用の問い合わせの答えを比べる
 */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import costByJob from "../../queries/cost-by-job.sql?raw";
import costByModel from "../../queries/cost-by-model.sql?raw";
import estimates from "../../queries/estimate-vs-actual.sql?raw";
import costByIssue from "../../queries/otel-cost-by-issue.sql?raw";
import pullLedger from "../../queries/pull-ledger.sql?raw";
import pullQuality from "../../queries/pull-quality-by-model.sql?raw";
import sessionCosts from "../../queries/session-costs.sql?raw";
import worker from "../../src/index.ts";
import { keepCostTotals } from "../../src/reconcile/cost-totals.ts";
import { FAKE_REPOSITORY as REPO } from "./support/fake-github.ts";
import { merged, revision, run } from "./support/pull-rows.ts";
import { clearRecords, count, insert, rows, startEachTestClean } from "./support/records.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2031, 2, 10, 5);
/** 合計に入れてよい所の終わり */
const LIMIT = Date.UTC(2031, 2, 10) - 30 * DAY;
/** 記録を置く最初の日の 0 時 */
const FIRST = LIMIT - 4 * DAY;

startEachTestClean();
beforeEach(() => {
  vi.setSystemTime(NOW);
});

let seq = 0;
type Event = {
  usd?: number | null;
  model?: string | null;
  agent?: string;
  /** 道具の使用の ID。あれば道具の結果の行にする */
  tool?: string;
  success?: number;
  received?: number;
  repository?: string;
  issue?: number;
};
const attributesOf = (o: Event) =>
  JSON.stringify({
    agent_id: o.agent,
    "agent.name": o.agent && "general-purpose",
    tool_use_id: o.tool,
  });
const kindOf = (o: Event) =>
  o.tool === undefined
    ? { name: "claude_code.api_request", model: o.model ?? "model-a", input_tokens: 100 }
    : { name: "claude_code.tool_result", model: null, input_tokens: null };
const event = (session: string | null, at: number, o: Event = {}) =>
  insert("otel_events", {
    id: `e-${++seq}`,
    repository: o.repository ?? REPO,
    at,
    session_id: session,
    issue: o.issue ?? null,
    run: o.issue === undefined ? null : 1,
    success: o.success ?? null,
    ...kindOf(o),
    cost_usd: o.usd ?? null,
    attributes: attributesOf(o),
    attribute_keys: o.agent === undefined ? "[]" : '["agent_id"]',
    resource: "{}",
    resource_keys: "[]",
    received_at: o.received ?? at + 1000,
  });
type Work = { session: string; at: number; pr?: number; repository?: string };
const work = (o: Work) =>
  insert("session_works", {
    repository: o.repository ?? REPO,
    session_id: o.session,
    at: o.at,
    kind: "fix",
    title: "作業",
    pr: o.pr ?? null,
  });
type Made = { session: string; pr: number; at: number };
const made = (o: Made) =>
  insert("session_pulls", {
    repository: REPO,
    session_id: o.session,
    pr: o.pr,
    title: `題 ${o.pr}`,
    at: o.at,
  });
type Claim = { issue: number; run: number; session: string; repository?: string };
const claim = (o: Claim) =>
  insert("routine_claims", {
    repository: o.repository ?? REPO,
    id: `c-${++seq}`,
    issue: o.issue,
    run: o.run,
    claimed: 1,
    session_id: o.session,
    received_at: FIRST,
  });
const session = (id: string) => insert("sessions", { repository: REPO, session_id: id });
type Activity = { kind: string; id: string; word: string };
const activity = (o: Activity) =>
  insert("local_activities", { repository: REPO, pr: 1, clone: "clone", ...o, received_at: 1 });

/** 受けた日 4 日分に散らした、自動の回と人と進めたセッションの見本 */
const sample = () => [
  // 2 つの回を取ったセッション。日をまたぎ、回のリポジトリと違う記録も混じる
  run(7, 1, "implement"),
  run(7, 2, "fix"),
  session("auto"),
  claim({ issue: 7, run: 1, session: "auto" }),
  claim({ issue: 7, run: 2, session: "auto" }),
  revision(70, 7, 1, 1),
  merged(70, 7, NOW),
  event("auto", FIRST + 23 * HOUR, { usd: 0.1, model: "model-a", issue: 7 }),
  event("auto", FIRST + 25 * HOUR, { usd: 0.7, model: "model-b" }),
  event("auto", FIRST + 26 * HOUR, { usd: 3, model: "model-c", agent: "a-1" }),
  event("auto", FIRST + 26 * HOUR, { usd: 0.2, model: "model-c", agent: "a-2", repository: "" }),
  event("auto", FIRST + 27 * HOUR, { tool: "t-1", success: 0 }),
  event("auto", FIRST + 28 * HOUR, { tool: "t-2", success: 1 }),
  event("auto", LIMIT + DAY, { usd: 0.3, model: "model-a" }),
  activity({ kind: "agent", id: "a-1", word: "code" }),
  // コマンドの記録だけが結べる回。サブエージェントの役は「不明」になる
  run(8, 1, "implement"),
  session("bash"),
  claim({ issue: 8, run: 1, session: "bash" }),
  activity({ kind: "bash", id: "t-3", word: "test" }),
  event("bash", FIRST + 2 * DAY, { usd: 0.5, agent: "b-1" }),
  event("bash", FIRST + 2 * DAY, { tool: "t-3", success: 1 }),
  // 回に結べない記録と、セッションの分からない記録
  event("talk", FIRST + DAY, { usd: 1.5 }),
  event(null, FIRST + DAY, { usd: 0.25 }),
  event("unpriced", FIRST + DAY, { usd: null }),
  // 作業を伝えて PR を 2 つ作り、合計に入れた後に再開したセッション
  work({ session: "made", at: FIRST }),
  made({ session: "made", pr: 1, at: FIRST + 2 * HOUR }),
  merged(1, null, NOW),
  event("made", FIRST + HOUR, { usd: 2 }),
  event("made", FIRST + 3 * HOUR, { usd: 4 }),
  work({ session: "made", at: FIRST + 30 * HOUR }),
  made({ session: "made", pr: 2, at: FIRST + 32 * HOUR }),
  merged(2, null, NOW),
  event("made", FIRST + 31 * HOUR, { usd: 8 }),
  work({ session: "made", at: LIMIT + 2 * DAY, pr: 1 }),
  event("made", LIMIT + 2 * DAY + HOUR, { usd: 16 }),
  // 割り当て先のリポジトリが、記録と違うセッション
  event("moved", FIRST + 5 * HOUR, { usd: 32, repository: "" }),
  made({ session: "moved", pr: 3, at: FIRST + DAY }),
  work({ session: "named", at: FIRST, pr: 4, repository: "o/other" }),
  event("named", FIRST + 5 * HOUR, { usd: 64 }),
  // 起きてから何日も遅れて届いた記録
  event("made", FIRST + 4 * HOUR, { usd: 128, received: LIMIT + 3 * DAY }),
  event("talk", FIRST + 4 * HOUR, { usd: 256, received: FIRST + 3 * DAY }),
];

const QUERIES = {
  costByJob,
  costByModel,
  costByIssue,
  pullQuality,
  sessionCosts,
  pullLedger,
  estimates,
  runCosts: "SELECT * FROM run_costs ORDER BY repository, issue, run",
  works: "SELECT * FROM work_results ORDER BY repository, first_pr",
  links: `SELECT session_id, repository, work_at, pr, basis, SUM(requests) AS requests, SUM(cost_usd) AS cost_usd
    FROM session_requests GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5`,
};
async function answers(): Promise<Record<string, unknown[]>> {
  const found: Record<string, unknown[]> = {};
  for (const [name, sql] of Object.entries(QUERIES)) found[name] = await rows(sql);
  return found;
}

const until = () => count("SELECT until AS n FROM otel_totals_until");
/** 進める所が無くなるまで流し、進めた先を並べる */
async function keepAll(db: D1Database = env.DB): Promise<number[]> {
  const moved: number[] = [];
  for (;;) {
    const next = await keepCostTotals({ DB: db }, NOW);
    if (next === null) return moved;
    moved.push(next);
  }
}
const deleteTotaled = () =>
  env.DB.prepare(
    "DELETE FROM otel_events WHERE received_at < (SELECT until FROM otel_totals_until)",
  ).run();

describe("費用の集計の答え", () => {
  it("合計に入れる前と後と、元の記録を消した後で、どの問い合わせも同じ答えを出す", async () => {
    await env.DB.batch(sample());
    const before = await answers();
    // 見本が薄くて素通りしないよう、場面ごとの行があることを先に見る
    expect(Object.values(before).every((found) => found.length > 0)).toBe(true);
    expect(before["sessionCosts"]).toContainEqual(
      expect.objectContaining({ repository: REPO, pr: 1, cost_usd: 2 + 4 + 16 + 128 }),
    );
    expect(before["costByModel"]).toContainEqual(
      expect.objectContaining({ issue: 8, agent: "b-1", work_role: "不明" }),
    );

    expect(await keepAll()).toEqual([1, 2, 3, 4].map((n) => FIRST + n * DAY));
    expect(await answers()).toEqual(before);

    const { meta } = await deleteTotaled();
    expect(meta.changes).toBeGreaterThan(0);
    expect(await answers()).toEqual(before);
    expect(await count("SELECT COUNT(*) AS n FROM otel_events")).toBe(3);
  });

  it("1 日分ずつ進める途中の、どこで見ても同じ答えを出す", async () => {
    await env.DB.batch(sample());
    const before = await answers();
    while ((await keepCostTotals(env, NOW)) !== null) {
      await deleteTotaled();
      expect(await answers()).toEqual(before);
    }
  });

  it("30 日より長く休んでから作った PR に、合計に入った分も、元の記録を消した後も結ぶ", async () => {
    await env.DB.batch([event("a", FIRST, { usd: 40 }), event("a", LIMIT + DAY, { usd: 10 })]);
    await keepAll();
    await made({ session: "a", pr: 1, at: LIMIT + 2 * DAY }).run();
    const costs = () =>
      rows("SELECT pr, requests, cost_usd, time_only_usd FROM session_pull_costs");
    const whole = [{ pr: 1, requests: 2, cost_usd: 50, time_only_usd: 50 }];
    expect(await costs()).toEqual(whole);
    await deleteTotaled();
    expect(await costs()).toEqual(whole);
  });

  it("合計に入れた後に PR と作業が増えても、合計に入れなかったときと同じ答えを出す", async () => {
    // どの根拠の行も、合計に入った分にある
    const paused = () => [
      event("later", FIRST + HOUR, { usd: 512 }),
      work({ session: "later", at: FIRST + 2 * HOUR }),
      event("later", FIRST + 3 * HOUR, { usd: 1024 }),
      // 同じ日の中で、2 つの PR の前・同じ時刻・間と、作業の前・同じ時刻・後
      work({ session: "edge", at: FIRST + HOUR }),
      ...[1, 2, 3, 4, 5].map((h) => event("edge", FIRST + h * HOUR, { usd: 2 ** (10 + h) })),
      made({ session: "edge", pr: 5, at: FIRST + 2 * HOUR }),
      made({ session: "edge", pr: 9, at: FIRST + 3.5 * HOUR }),
      work({ session: "edge", at: FIRST + 4 * HOUR }),
    ];
    const resumed = () => [
      made({ session: "talk", pr: 6, at: NOW - 3 * HOUR }),
      work({ session: "later", at: NOW - 3 * HOUR }),
      made({ session: "later", pr: 7, at: NOW - 2 * HOUR }),
      made({ session: "edge", pr: 8, at: NOW - 2 * HOUR }),
      work({ session: "unpriced", at: NOW - 2 * HOUR, pr: 1 }),
    ];
    await env.DB.batch([...sample(), ...paused(), ...resumed()]);
    const expected = await answers();
    expect(new Set(expected["links"]?.map((r) => (r as { basis: string }).basis))).toEqual(
      new Set(["named", "same-work", "later-work", "time-only"]),
    );

    await clearRecords();
    await env.DB.batch([...sample(), ...paused()]);
    await keepAll();
    await env.DB.batch(resumed());
    expect(await answers()).toEqual(expected);
    await deleteTotaled();
    expect(await answers()).toEqual(expected);
  });

  it("2 つのリポジトリの回を取ったセッションで、道具の記録の無いほうの回の役を「不明」にしない", async () => {
    const other = "o/other";
    await env.DB.batch([
      run(7, 1, "implement"),
      insert("runs", { repository: other, issue: 9, run: 1, job: "fix", requested_at: FIRST }),
      session("both"),
      claim({ issue: 7, run: 1, session: "both" }),
      claim({ issue: 9, run: 1, session: "both", repository: other }),
      activity({ kind: "bash", id: "t-1", word: "test" }),
      event("both", FIRST, { usd: 1, agent: "b-1" }),
      event("both", FIRST, { tool: "t-1", success: 1 }),
      event("both", FIRST, { tool: "t-2", success: 1 }),
    ]);
    const roles = async () =>
      (await rows(costByModel)).map((r) => [r["repository"], r["work_role"], r["cost_usd"]]);
    const expected = [
      [other, null, 1],
      [REPO, "不明", 1],
    ];
    expect(await roles()).toEqual(expected);
    await keepAll();
    expect(await roles()).toEqual(expected);
    await deleteTotaled();
    expect(await roles()).toEqual(expected);
  });
});

describe("合計を入れる仕事（keepCostTotals）", () => {
  const totals = () => rows("SELECT * FROM otel_totals ORDER BY rowid");
  const events = () => count("SELECT COALESCE(SUM(events), 0) AS n FROM otel_totals");

  it("もう 1 度流しても、次の日になるまで何も変えない", async () => {
    await env.DB.batch(sample());
    await keepAll();
    const kept = await totals();
    expect(await keepCostTotals(env, NOW)).toBeNull();
    expect(await totals()).toEqual(kept);
    expect(await until()).toBe(LIMIT);
    expect(await keepCostTotals(env, NOW + DAY)).toBe(LIMIT + DAY);
  });

  it("受けた時刻が境目ちょうどの記録は、次の日の分に入れる", async () => {
    await env.DB.batch([
      event("a", FIRST, { usd: 1, received: LIMIT - 1 }),
      event("a", FIRST, { usd: 2, received: LIMIT }),
    ]);
    await keepAll();
    expect(await rows("SELECT cost_usd FROM otel_totals")).toEqual([{ cost_usd: 1 }]);
    expect(await rows("SELECT SUM(cost_usd) AS usd FROM otel_costs")).toEqual([{ usd: 3 }]);
  });

  describe("境目を進める文が落ちるとき", () => {
    afterEach(async () => {
      await env.DB.prepare("DROP TRIGGER IF EXISTS broken").run();
    });

    it("足した分も残らず、やり直すと 1 度だけ入る", async () => {
      await env.DB.batch(sample());
      const before = await answers();
      await env.DB.prepare(
        "CREATE TRIGGER broken BEFORE UPDATE ON otel_totals_until BEGIN SELECT RAISE(ABORT, 'broken'); END",
      ).run();
      await expect(keepCostTotals(env, NOW)).rejects.toThrow("broken");
      expect([await events(), await until()]).toEqual([0, 0]);

      await env.DB.prepare("DROP TRIGGER broken").run();
      await keepAll();
      expect(await answers()).toEqual(before);
    });
  });

  it("境目を読んだ後に、別の Worker が同じ日を先に入れても、2 度は足さない", async () => {
    await env.DB.batch(sample());
    let others = 0;
    const late = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        if (others++ === 0) await keepCostTotals(env, NOW);
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    await keepCostTotals({ DB: late }, NOW);
    expect(await until()).toBe(FIRST + DAY);
    expect(await events()).toBe(
      await count("SELECT COUNT(*) AS n FROM otel_events WHERE received_at < ?", FIRST + DAY),
    );
  });

  it("毎時の仕事が 1 日分を進め、落ちてもほかの仕事を止めない", async () => {
    await event("a", FIRST, { usd: 1 }).run();
    const controller = createScheduledController({ scheduledTime: NOW, cron: "0 * * * *" });
    await worker.scheduled(controller, env);
    expect(await until()).toBe(FIRST + DAY);

    await env.DB.prepare("DELETE FROM otel_totals_until").run();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await worker.scheduled(controller, env);
      expect(logged).toHaveBeenCalledWith("利用記録の合計を残せませんでした", expect.anything());
    } finally {
      logged.mockRestore();
      await env.DB.prepare("INSERT INTO otel_totals_until (only_row, until) VALUES (1, 0)").run();
    }
  });
});

it("session_requests は、1 つのセッションを見るとき、ほかのセッションの記録を読まない", async () => {
  await env.DB.batch(Array.from({ length: 300 }, (_, i) => event("other", FIRST + i, { usd: 1 })));
  const sql = "SELECT * FROM session_requests WHERE session_id IN ('one')";
  expect((await env.DB.prepare(sql).all()).meta.rows_read).toBeLessThan(100);
});
