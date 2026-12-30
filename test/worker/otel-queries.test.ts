import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import costByJob from "../../queries/cost-by-job.sql?raw";
import costByModel from "../../queries/cost-by-model.sql?raw";
import costByIssue from "../../queries/otel-cost-by-issue.sql?raw";
import stopReasons from "../../queries/otel-stop-reasons.sql?raw";
import sessionCosts from "../../queries/session-costs.sql?raw";
import sessionWorks from "../../queries/session-works.sql?raw";

// 問い合わせは queries/*.sql をそのまま流す（ここには書き写さない）。期待の値は、下の見本の行から手で計算したもの。
const run = async <T = Record<string, unknown>>(sql: string): Promise<T[]> =>
  (await env.DB.prepare(sql).all<T>()).results;

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM otel_events").run();
});

let seq = 0;

type EventRow = {
  name: string;
  at: number;
  issue?: number | null;
  run?: number | null;
  session?: string | null;
  ccr?: string | null;
  tool?: string;
  success?: boolean;
  errorType?: string | undefined;
  decision?: string;
  source?: string;
  status?: number;
  model?: string;
  cost?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheCreation?: number;
  agent?: { name: string; id: string };
  toolUseId?: string;
};

/** 道具の列（INSERT の tool_name から decision_source までの順） */
const toolColumns = (o: EventRow) => [
  o.tool ?? null,
  o.success === undefined ? null : Number(o.success),
  o.errorType ?? null,
  o.decision ?? null,
  o.source ?? null,
];

/** API の列（INSERT の status_code から cache_creation_tokens までの順） */
const apiColumns = (o: EventRow) => [
  o.status ?? null,
  o.model ?? null,
  o.cost ?? null,
  o.input ?? null,
  o.output ?? null,
  o.cacheRead ?? null,
  o.cacheCreation ?? null,
];

/** otel_events の 1 行（受け口が入れる形の、問い合わせに要る列だけ） */
const event = (o: EventRow) =>
  env.DB.prepare(
    `INSERT INTO otel_events
       (id, name, at, session_id, ccr_session_id, issue, run, tool_name, success, error_type,
        decision, decision_source,
        status_code, model, cost_usd, input_tokens, output_tokens, cache_read_tokens,
        cache_creation_tokens, attributes, attribute_keys, resource, resource_keys, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '{}', '[]', ?)`,
  ).bind(
    `e-${++seq}`,
    o.name,
    o.at,
    o.session === undefined ? "s1" : o.session,
    o.ccr ?? null,
    o.issue ?? null,
    o.run ?? null,
    ...toolColumns(o),
    ...apiColumns(o),
    JSON.stringify({
      "agent.name": o.agent?.name,
      agent_id: o.agent?.id,
      tool_use_id: o.toolUseId,
    }),
    o.at,
  );

describe("queries/otel-stop-reasons.sql（止まった理由の種類）", () => {
  it("道具の失敗・断られた操作・API の失敗・拒否を、Issue・回・セッションごとに数える", async () => {
    // 道具の失敗（試しで届いた形: Bash の失敗は error_type が ShellError）。成功は数えない
    const toolResult = (at: number, success: boolean) =>
      event({
        name: "claude_code.tool_result",
        at,
        issue: 7,
        run: 1,
        ccr: "c1",
        tool: "Bash",
        success,
        errorType: success ? undefined : "ShellError",
      });
    await env.DB.batch([
      toolResult(1, false),
      toolResult(2, false),
      toolResult(3, false),
      toolResult(4, true),
      // Issue 7・回 1・クラウドのセッション c1
      event({
        name: "claude_code.tool_decision",
        at: 10,
        issue: 7,
        run: 1,
        ccr: "c1",
        tool: "Bash",
        decision: "reject",
        source: "config",
      }),
      event({
        name: "claude_code.tool_decision",
        at: 20,
        issue: 7,
        run: 1,
        ccr: "c1",
        tool: "Bash",
        decision: "reject",
        source: "config",
      }),
      event({
        name: "claude_code.tool_decision",
        at: 30,
        issue: 7,
        run: 1,
        ccr: "c1",
        tool: "Edit",
        decision: "accept",
        source: "config",
      }),
      event({ name: "claude_code.api_error", at: 40, issue: 7, run: 1, ccr: "c1", status: 529 }),
      event({
        name: "claude_code.api_refusal",
        at: 50,
        issue: 7,
        run: 1,
        ccr: "c1",
        model: "model-x",
      }),
      // 数えないもの: tool_result の reject（tool_decision と 2 重）・成功した api_request
      event({
        name: "claude_code.tool_result",
        at: 60,
        issue: 7,
        run: 1,
        ccr: "c1",
        decision: "reject",
      }),
      event({ name: "claude_code.api_request", at: 70, issue: 7, run: 1, ccr: "c1" }),
      // Issue の分からない手元のセッション s9
      event({ name: "claude_code.api_error", at: 80, session: "s9" }),
    ]);

    expect(await run(stopReasons)).toEqual([
      {
        // 記録を直に入れたので、リポジトリの列は既定の値
        repository: "",
        issue: null,
        run: null,
        session: "s9",
        reason: "api-error",
        detail: "-",
        n: 1,
        first_at: 80,
        last_at: 80,
        meaning: "API の失敗",
      },
      {
        // 記録を直に入れたので、リポジトリの列は既定の値
        repository: "",
        issue: 7,
        run: 1,
        session: "c1",
        reason: "tool-failed",
        detail: "Bash / ShellError",
        n: 3,
        first_at: 1,
        last_at: 3,
        meaning: "道具の失敗",
      },
      {
        // 記録を直に入れたので、リポジトリの列は既定の値
        repository: "",
        issue: 7,
        run: 1,
        session: "c1",
        reason: "denied",
        detail: "Bash / config",
        n: 2,
        first_at: 10,
        last_at: 20,
        meaning: "断られた操作",
      },
      {
        // 記録を直に入れたので、リポジトリの列は既定の値
        repository: "",
        issue: 7,
        run: 1,
        session: "c1",
        reason: "api-error",
        detail: "529",
        n: 1,
        first_at: 40,
        last_at: 40,
        meaning: "API の失敗",
      },
      {
        // 記録を直に入れたので、リポジトリの列は既定の値
        repository: "",
        issue: 7,
        run: 1,
        session: "c1",
        reason: "refusal",
        detail: "model-x",
        n: 1,
        first_at: 50,
        last_at: 50,
        meaning: "拒否",
      },
    ]);
  });

  it("記録が無ければ行も無い", async () => {
    expect(await run(stopReasons)).toEqual([]);
  });
});

describe("queries/otel-cost-by-issue.sql（Issue と回ごとの費用とトークン）", () => {
  it("api_request の費用とトークンを、Issue と回ごとに足す", async () => {
    await env.DB.batch([
      event({
        name: "claude_code.api_request",
        at: 10,
        issue: 7,
        run: 1,
        ccr: "c1",
        cost: 0.1,
        input: 100,
        output: 10,
        cacheRead: 5,
        cacheCreation: 1,
      }),
      event({
        name: "claude_code.api_request",
        at: 20,
        issue: 7,
        run: 1,
        ccr: "c2",
        cost: 0.2,
        input: 200,
        output: 20,
      }),
      event({
        name: "claude_code.api_request",
        at: 30,
        issue: 7,
        run: 2,
        ccr: "c3",
        cost: 0.05,
        input: 50,
        output: 5,
      }),
      event({ name: "claude_code.api_request", at: 40, session: "s9", cost: 1 }),
      // 数えないもの
      event({ name: "claude_code.api_error", at: 50, issue: 7, run: 1, ccr: "c1" }),
      event({ name: "claude_code.tool_result", at: 60, issue: 7, run: 1, ccr: "c1" }),
    ]);

    expect(await run(costByIssue)).toEqual([
      {
        // 記録を直に入れたので、リポジトリの列は既定の値
        repository: "",
        issue: null,
        run: null,
        sessions: 1,
        requests: 1,
        cost_usd: 1,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        first_at: 40,
        last_at: 40,
      },
      {
        // 記録を直に入れたので、リポジトリの列は既定の値
        repository: "",
        issue: 7,
        run: 1,
        sessions: 2,
        requests: 2,
        cost_usd: 0.3,
        input_tokens: 300,
        output_tokens: 30,
        cache_read_tokens: 5,
        cache_creation_tokens: 1,
        first_at: 10,
        last_at: 20,
      },
      {
        // 記録を直に入れたので、リポジトリの列は既定の値
        repository: "",
        issue: 7,
        run: 2,
        sessions: 1,
        requests: 1,
        cost_usd: 0.05,
        input_tokens: 50,
        output_tokens: 5,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        first_at: 30,
        last_at: 30,
      },
    ]);
  });
});

describe("queries/cost-by-job.sql（仕事ごとの費用とトークン・その他）", () => {
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM runs"),
      env.DB.prepare("DELETE FROM sessions"),
      env.DB.prepare("DELETE FROM routine_claims"),
    ]);
  });

  const runRow = (issue: number, runNo: number, job: string | null) =>
    env.DB.prepare("INSERT INTO runs (issue, run, job) VALUES (?, ?, ?)").bind(issue, runNo, job);

  /** 受け口が otel_events から書く形を、ここでは直に入れる */
  const sessionRow = (id: string, issue: number | null, runNo: number | null) =>
    env.DB.prepare("INSERT INTO sessions (session_id, issue, run) VALUES (?, ?, ?)").bind(
      id,
      issue,
      runNo,
    );

  const claimRow = (id: string, issue: number, runNo: number, claimed: boolean, session: string) =>
    env.DB.prepare(
      `INSERT INTO routine_claims (id, issue, run, job, claimed, session_id, received_at)
       VALUES (?, ?, ?, 'implement', ?, ?, 1)`,
    ).bind(id, issue, runNo, Number(claimed), session);

  const request = (session: string | null, cost: number, input: number, output = 0) =>
    event({ name: "claude_code.api_request", at: 1, session, cost, input, output });

  it("回に結べるセッションを仕事ごとに足し、結べないセッションを「その他」に入れる", async () => {
    await env.DB.batch([
      runRow(7, 1, "implement"),
      runRow(7, 2, "fix"),
      runRow(8, 1, "implement"),
      runRow(9, 1, null),
      // 1. /claim（routine_claims.session_id）で回 7-1 に結べるセッション（factory.* が無い）
      sessionRow("sa", null, null),
      claimRow("claim-sa", 7, 1, true, "sa"),
      event({
        name: "claude_code.api_request",
        at: 1,
        session: "sa",
        cost: 0.1,
        input: 100,
        output: 10,
        cacheRead: 5,
        cacheCreation: 1,
      }),
      event({ name: "claude_code.tool_result", at: 2, session: "sa" }),
      // 2. factory.issue・factory.round（sessions.issue/run）で回に結べるセッション
      sessionRow("sb", 8, 1),
      request("sb", 0.2, 200, 20),
      sessionRow("sc", 7, 2),
      request("sc", 0.05, 50, 5),
      sessionRow("sd", 9, 1),
      request("sd", 0.01, 10),
      // 3. どちらでも結べないセッション
      // issue だけあって run が無い（/claim でも結べない）
      sessionRow("se", 7, null),
      request("se", 0.3, 300),
      // /claim で取れなかった（claimed = 0）
      sessionRow("sf", null, null),
      claimRow("claim-sf", 7, 1, false, "sf"),
      request("sf", 0.4, 400),
      // issue・run はあるが、回の行（runs）が無い
      sessionRow("sg", 10, 1),
      request("sg", 0.02, 20),
      // session_id の無い記録
      request(null, 0.5, 500),
    ]);

    const rows = await run<{ bucket: string; job: string | null; cost_usd: number }>(costByJob);
    // 記録を直に入れたので、リポジトリの列は既定の値
    expect(rows).toEqual([
      {
        bucket: "job",
        repository: "",
        job: null,
        runs: 1,
        sessions: 1,
        api_requests: 1,
        input_tokens: 10,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cost_usd: 0.01,
      },
      {
        bucket: "job",
        repository: "",
        job: "fix",
        runs: 1,
        sessions: 1,
        api_requests: 1,
        input_tokens: 50,
        output_tokens: 5,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cost_usd: 0.05,
      },
      {
        bucket: "job",
        repository: "",
        job: "implement",
        runs: 2,
        sessions: 2,
        api_requests: 2,
        input_tokens: 300,
        output_tokens: 30,
        cache_read_tokens: 5,
        cache_creation_tokens: 1,
        cost_usd: 0.3,
      },
      {
        bucket: "other",
        repository: "",
        job: null,
        runs: 0,
        sessions: 3,
        api_requests: 4,
        input_tokens: 1220,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cost_usd: 1.22,
      },
    ]);

    // 各セッションが 1 つの回だけを取る見本なので、全行の合計は元の表の合計と合う
    const [total] = await run<{ cost: number }>("SELECT SUM(cost_usd) AS cost FROM otel_events");
    const sum = rows.reduce((acc, row) => acc + row.cost_usd, 0);
    expect(sum).toBeCloseTo(total.cost, 6);
  });

  it("記録も回も無ければ行も無い", async () => {
    expect(await run(costByJob)).toEqual([]);
  });
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const clearSessions = () =>
  env.DB.batch(
    ["session_pulls", "session_works", "routine_claims"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
const spent = (session: string, cost: number, at: number) =>
  event({ name: "claude_code.api_request", at, session, cost, input: 100, output: 10 });
const pull = (session: string, pr: number, at: number) =>
  env.DB.prepare(
    "INSERT INTO session_pulls (repository, session_id, pr, title, at) VALUES ('o/r', ?, ?, ?, ?)",
  ).bind(session, pr, `題 ${pr}`, at);
const work = (session: string, at: number, pr: number | null = null) =>
  env.DB.prepare(
    `INSERT INTO session_works (repository, session_id, at, kind, title, pr)
     VALUES ('o/r', ?, ?, 'fix', ?, ?)`,
  ).bind(session, at, `作業 ${at}`, pr);

describe("queries/session-costs.sql（人と進めるセッションの、PR ごとの費用）", () => {
  beforeEach(clearSessions);

  const costs = async () =>
    Object.fromEntries((await run(sessionCosts)).map((r) => [String(r["pr"]), r["cost_usd"]]));

  it("PR を作った時刻で分け、結べない分は 1 行にまとめ、自動の回は除く", async () => {
    await env.DB.batch([
      spent("a", 3, 1),
      pull("a", 1, 2),
      spent("b", 4, 1), // PR 1 を続けた別のセッション。その後で PR 2 も作った
      pull("b", 1, 2),
      spent("b", 2, 3),
      pull("b", 2, 4),
      spent("b", 1, 5),
      spent("talk", 1, 3),
      spent("talk2", 0.5, 4),
      spent("routine", 9, 5),
      spent("refused", 7, 6),
      env.DB.prepare(
        `INSERT INTO routine_claims (id, issue, run, job, claimed, session_id, received_at)
         VALUES ('c1', 1, 1, 'implement', 1, 'routine', 0), ('c2', 1, 1, 'implement', 0, 'refused', 0)`,
      ),
    ]);
    const found = await run(sessionCosts);
    expect(
      found.map((r) => [r["repository"], r["pr"], r["title"], r["sessions"], r["cost_usd"]]),
    ).toEqual([
      ["o/r", 1, "題 1", 2, 7],
      ["o/r", 2, "題 2", 1, 3],
      ["", null, null, 2, 1.5],
    ]);
    expect(found[0]?.["input_tokens"]).toBe(200);
  });

  it("作業を伝えたセッションは、PR を作った後の直しを、次の PR でなくその PR に入れる", async () => {
    await env.DB.batch([
      work("a", 10), // 調査。PR を作らずに次へ移った
      spent("a", 1, 11),
      work("a", 20), // PR 1 を作って、指摘を直した
      spent("a", 2, 21),
      pull("a", 1, 22),
      spent("a", 4, 23),
      work("a", 30), // PR 2
      spent("a", 8, 31),
      pull("a", 2, 32),
      work("a", 40, 1), // 名指しして PR 1 に戻った
      spent("a", 16, 41),
      work("a", 50), // PR のためでない、最後の作業
      spent("a", 32, 51),
    ]);
    expect(await costs()).toEqual({ 1: 1 + 2 + 4 + 16, 2: 8, null: 32 });
  });

  it("キャッシュのトークンも数える", async () => {
    await env.DB.batch([
      spent("a", 1, 1),
      env.DB.prepare("UPDATE otel_events SET cache_read_tokens = 900, cache_creation_tokens = 50"),
      pull("a", 1, 2),
    ]);
    expect(await run(sessionCosts)).toMatchObject([
      { input_tokens: 100, output_tokens: 10, cache_read_tokens: 900, cache_creation_tokens: 50 },
    ]);
  });

  it("値の無いトークンは、0 でなく NULL にする", async () => {
    await env.DB.batch([
      spent("a", 1, 1),
      env.DB.prepare("UPDATE otel_events SET input_tokens = NULL"),
      pull("a", 1, 2),
    ]);
    expect(await run(sessionCosts)).toMatchObject([
      { input_tokens: null, output_tokens: 10, cache_read_tokens: null },
    ]);
  });

  it("PR を作る前の記録も後の記録も無い PR は、0 の行を出さない", async () => {
    await env.DB.batch([pull("a", 1, 1), spent("a", 5, 2), pull("a", 2, 3)]);
    expect(await costs()).toEqual({ 2: 5 });
  });

  it("作業ごとの費用（session-works.sql）は、期間の前に終わったセッションの記録を読まない", async () => {
    const now = Date.now();
    await env.DB.batch([
      work("old", 1),
      ...Array.from({ length: 300 }, (_, i) => spent("old", 1, 2 + i)),
      work("new", now),
      spent("new", 7, now + 1),
    ]);
    const { results, meta } = await env.DB.prepare(sessionWorks).all();
    expect(results).toMatchObject([{ title: `作業 ${now}`, cost: 7 }]);
    expect(meta.rows_read).toBeLessThan(100);
  });

  it("作業ごとの費用を日本時間の日で分け、伝えなかったセッションは PR ごとに出し、自動の回は除く", async () => {
    const midnight = Math.floor((Date.now() + 9 * HOUR) / DAY) * DAY - 9 * HOUR;
    const [today, before] = [midnight, midnight - DAY].map((at) =>
      new Date(at + 9 * HOUR).toISOString().slice(0, 10),
    );
    await env.DB.batch([
      work("a", midnight - 10),
      spent("a", 1, midnight - 5),
      spent("a", 2, midnight + 1),
      work("silent", midnight - 10), // 費用の記録が無い
      spent("b", 4, midnight - 5),
      pull("b", 7, midnight - 1),
      work("routine", midnight - 10),
      spent("routine", 9, midnight - 5),
      env.DB.prepare(
        `INSERT INTO routine_claims (id, issue, run, job, claimed, session_id, received_at)
         VALUES ('c1', 1, 1, 'implement', 1, 'routine', 0)`,
      ),
    ]);
    const found = await run(sessionWorks);
    expect(found.map((r) => [r["day"], r["kind"], r["pr"], r["cost"]])).toEqual([
      [today, "fix", null, 2],
      [before, null, 7, 4],
      [before, "fix", null, 1],
      [before, "fix", null, null],
    ]);
  });
});

describe("session_requests の basis と、PR ごとの内訳（どう結び付けたか）", () => {
  beforeEach(clearSessions);

  it("PR に結んだ根拠を呼び出しごとに出し、PR ごとの内訳の合計を cost_usd と一致させる", async () => {
    await env.DB.batch([
      spent("a", 0.5, 5), // はじめに伝える前の分は、はじめの作業の区分になる
      work("a", 10), // PR を作らなかった調査
      spent("a", 1, 11),
      work("a", 20),
      spent("a", 2, 21),
      pull("a", 1, 22),
      spent("a", 4, 23), // PR を作った後の直し
      work("a", 30, 1),
      spent("a", 8, 31),
      work("a", 40), // PR のためでない、最後の作業
      spent("a", 16, 41),
      spent("b", 32, 1),
      pull("b", 1, 2),
      spent("b", 64, 3),
      spent("talk", 128, 1),
    ]);
    expect(
      (await run("SELECT cost_usd, pr, basis FROM session_requests ORDER BY cost_usd")).map((r) => [
        r["cost_usd"],
        r["pr"],
        r["basis"],
      ]),
    ).toEqual([
      [0.5, 1, "later-work"],
      [1, 1, "later-work"],
      [2, 1, "same-work"],
      [4, 1, "same-work"],
      [8, 1, "named"],
      [16, null, "unlinked"],
      [32, 1, "time-only"],
      [64, 1, "time-only"],
      [128, null, "unlinked"],
    ]);
    const unlinked = {
      named_usd: null,
      same_work_usd: null,
      later_work_usd: null,
      time_only_usd: null,
    };
    const parts = { named_usd: 8, same_work_usd: 6, later_work_usd: 1.5, time_only_usd: 96 };
    const found = await run(sessionCosts);
    expect(found).toMatchObject([
      { pr: null, cost_usd: 128, ...unlinked },
      { pr: 1, cost_usd: Object.values(parts).reduce((sum, usd) => sum + usd, 0), ...parts },
      { pr: null, cost_usd: 16, ...unlinked },
    ]);
  });

  it("次の作業を伝えたのと同じ時刻に作った PR は、後の作業の PR とみなす", async () => {
    await env.DB.batch([work("a", 10), spent("a", 1, 11), work("a", 20), pull("a", 1, 20)]);
    expect(await run(sessionCosts)).toMatchObject([
      { pr: 1, cost_usd: 1, same_work_usd: 0, later_work_usd: 1 },
    ]);
  });

  it("内訳の列をいくつ読んでも、割り当てを決め直さない（読む行が増えない）", async () => {
    await env.DB.batch([
      ...Array.from({ length: 30 }, (_, i) => [
        work("a", i * 10),
        spent("a", 1, i * 10 + 1),
      ]).flat(),
      pull("a", 1, 1000), // 題を引く走査が混ざらないよう、PR は 1 つだけ
    ]);
    const read = async (sql: string) => (await env.DB.prepare(sql).all()).meta.rows_read;
    const once = await read("SELECT repository, pr, basis, cost_usd FROM session_requests");
    expect(await read(sessionCosts)).toBeLessThan(once * 1.5);
  });

  it("費用の記録が無い PR は、内訳も 0 でなく NULL にする", async () => {
    await env.DB.batch([
      spent("a", 1, 1),
      env.DB.prepare("UPDATE otel_events SET cost_usd = NULL"),
      pull("a", 1, 2),
    ]);
    expect(await run(sessionCosts)).toMatchObject([{ pr: 1, cost_usd: null, time_only_usd: null }]);
  });
});

describe("queries/cost-by-model.sql（本体とサブエージェントの、モデルごとの費用）", () => {
  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM runs"),
      env.DB.prepare("DELETE FROM sessions"),
      env.DB.prepare("DELETE FROM routine_claims"),
      env.DB.prepare("DELETE FROM local_activities"),
    ]);
  });

  const request = (session: string, model: string, cost: number, agentId?: string) =>
    event({
      name: "claude_code.api_request",
      at: 1,
      session,
      model,
      cost,
      output: 10,
      ...(agentId === undefined ? {} : { agent: { name: "general-purpose", id: agentId } }),
    });
  const claimed = () => [
    env.DB.prepare("INSERT INTO runs (issue, run, job) VALUES (7, 1, 'implement')"),
    env.DB.prepare("INSERT INTO sessions (session_id) VALUES ('sa'), ('other')"),
    env.DB.prepare(
      `INSERT INTO routine_claims (id, issue, run, job, claimed, session_id, received_at)
       VALUES ('claim-sa', 7, 1, 'implement', 1, 'sa', 1)`,
    ),
  ];
  const activity = (kind: "agent" | "bash", id: string, word: string) =>
    env.DB.prepare(
      `INSERT INTO local_activities (repository, pr, clone, kind, id, word, received_at)
       VALUES ('', 1, 'clone', ?, ?, ?, 1)`,
    ).bind(kind, id, word);

  it("1 つの回を、役・サブエージェント・モデルに分けて足す。回に結べないセッションは入れない", async () => {
    await env.DB.batch([
      ...claimed(),
      request("sa", "claude-opus-5-6", 0.4),
      request("sa", "claude-opus-5-6", 0.5),
      request("sa", "claude-opus-5-6", 0.1, "classify"),
      request("sa", "claude-sonnet-5-6", 0.3, "write"),
      request("sa", "claude-sonnet-5-6", 0.2, "verify"),
      request("other", "claude-opus-5-6", 9),
    ]);

    const rows = await run(costByModel);
    const row = (agent: string | null, model: string, api_requests: number, cost_usd: number) => ({
      repository: "",
      issue: 7,
      run: 1,
      job: "implement",
      role: agent === null ? "main" : "general-purpose",
      agent,
      work_role: agent === null ? "main" : null,
      model,
      api_requests,
      output_tokens: api_requests * 10,
      cost_usd,
    });
    expect(rows).toEqual([
      row(null, "claude-opus-5-6", 2, 0.9),
      row("write", "claude-sonnet-5-6", 1, 0.3),
      row("verify", "claude-sonnet-5-6", 1, 0.2),
      row("classify", "claude-opus-5-6", 1, 0.1),
    ]);
  });

  const workRoles = async () =>
    (await run(costByModel)).map((row) => [
      row["agent"],
      row["work_role"],
      row["api_requests"],
      row["cost_usd"],
    ]);
  const bash = () =>
    event({
      name: "claude_code.tool_result",
      at: 1,
      session: "sa",
      tool: "Bash",
      toolUseId: "t-1",
    });

  it("記録のある回では、サブエージェントの役を出し、結べない分は other と混ぜずに不明と出す", async () => {
    await env.DB.batch([
      ...claimed(),
      request("sa", "claude-opus-5-6", 0.9),
      request("sa", "claude-sonnet-5-6", 0.3, "a-1"),
      request("sa", "claude-sonnet-5-6", 0.2, "a-1"),
      request("sa", "claude-opus-5-6", 0.2, "a-2"),
      request("sa", "claude-opus-5-6", 0.1, "a-3"),
      activity("agent", "a-1", "code"),
      activity("agent", "a-2", "other"),
    ]);
    expect(await workRoles()).toEqual([
      [null, "main", 1, 0.9],
      ["a-1", "code", 2, 0.5],
      ["a-2", "other", 1, 0.2],
      ["a-3", "不明", 1, 0.1],
    ]);
  });

  it("コマンドの記録だけが結べる回でも、役は不明と出す。コマンドの行は、数にも費用にも入れない", async () => {
    await env.DB.batch([
      ...claimed(),
      request("sa", "claude-opus-5-6", 0.9),
      request("sa", "claude-opus-5-6", 0.1, "a-1"),
      bash(),
      activity("bash", "t-1", "test"),
    ]);
    expect(await workRoles()).toEqual([
      [null, "main", 1, 0.9],
      ["a-1", "不明", 1, 0.1],
    ]);
  });
});
