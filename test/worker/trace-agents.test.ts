/**
 * 管理画面の「PR のトレース」の、回・エージェント・費用（src/console/trace-runs.ts）。リポジトリとセッションはすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AgentSpan, RunSpan, TraceSpan } from "../../src/console/core/trace.ts";
import {
  call,
  cleanConsole,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";
import { clearRecords, rows } from "./support/records.ts";

const PR = 7;
const ISSUE = 70;
const MIN = 60_000;
const OPENED = NOW - 60 * MIN;
/** 記録の綴りは、台帳の行（REPOSITORY）とも、記録どうしでも違う */
const UPPER = REPOSITORY.toUpperCase();
const LOWER = REPOSITORY.toLowerCase();
const at = (minutes: number) => OPENED + minutes * MIN;

const clean = () =>
  env.DB.batch(
    ["local_findings", "session_pulls", "session_works"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await clearRecords();
  await clean();
});

const insert = (table: string, row: Record<string, string | number | null>) =>
  env.DB.prepare(
    `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?")})`,
  ).bind(...Object.values(row));

let seq = 0;
type Event = {
  name?: string;
  usd?: number;
  tool?: string;
  success?: number;
  agent?: string;
  parent?: string;
  /** agent_id の値を残していない、古い記録 */
  nameless?: boolean;
  extra?: Record<string, unknown>;
};
const isSub = (o: Event) => o.agent !== undefined || o.nameless === true;
const attributesOf = (o: Event) =>
  JSON.stringify({ agent_id: o.agent, parent_agent_id: o.parent, ...o.extra });

/** from〜to 分に動いた 1 つの出来事 */
const event = (session: string, [from, to]: [number, number], o: Event = {}) =>
  insert("otel_events", {
    id: `e-${++seq}`,
    name: `claude_code.${o.name ?? "api_request"}`,
    at: at(to),
    session_id: session,
    duration_ms: (to - from) * MIN,
    tool_name: o.tool ?? null,
    success: o.success ?? null,
    model: o.tool === undefined ? "model-a" : null,
    cost_usd: o.usd ?? null,
    attributes: attributesOf(o),
    attribute_keys: isSub(o) ? '["agent_id"]' : "[]",
    resource: "{}",
    resource_keys: "[]",
    received_at: NOW,
  });
const tool = (session: string, span: [number, number], name: string, o: Event = {}) =>
  event(session, span, { name: "tool_result", tool: name, success: 1, ...o });

const pull = (issue: number | null, merged: number | null = null) =>
  insert("pull_requests", {
    repository: UPPER,
    pr: PR,
    issue,
    opened_at: OPENED,
    merged_at: merged,
    closed_at: merged,
  });

type Claimed = {
  run: number;
  job: string;
  session: string;
  /** 台帳での番号。会話で進めた PR では、PR の番号 */
  issue?: number;
  claimed?: number;
  requested?: number;
  repository?: string;
};
const claimRun = ({ run, job, session, issue = ISSUE, ...o }: Claimed) => [
  insert("runs", {
    repository: LOWER,
    issue,
    run,
    job,
    requested_at: o.requested ?? at(0),
    ended_at: at(20),
    end_kind: "done",
    outcome: "pr-created",
  }),
  insert("routine_claims", {
    id: `c-${++seq}`,
    repository: o.repository ?? LOWER,
    issue,
    run,
    job,
    claimed: o.claimed ?? 1,
    session_id: session,
    received_at: (o.requested ?? at(0)) + 1,
  }),
  insert("sessions", { repository: LOWER, session_id: session }),
];

type Made = { session: string; pr: number; minute: number; repository?: string };
const made = ({ session, pr, minute, repository = LOWER }: Made) =>
  insert("session_pulls", { repository, session_id: session, pr, title: "題", at: at(minute) });
type Work = { session: string; minute: number; pr?: number };
const work = ({ session, minute, pr }: Work) =>
  insert("session_works", {
    repository: LOWER,
    session_id: session,
    at: at(minute),
    kind: "build",
    title: "仕事",
    pr: pr ?? null,
  });

type Body = { cost_usd: number | null; dropped_spans: number; spans: TraceSpan[] };
async function read(): Promise<Body> {
  const query = new URLSearchParams({ repository: REPOSITORY, pr: String(PR) });
  const path = ["/api/accounts/acme/trace", query.toString()].join("?");
  const response = await call(path, await signIn("code-a"));
  expect(response.status).toBe(200);
  return (await response.json()) as Body;
}
const agentsOf = ({ spans }: Body) =>
  spans.filter((span): span is AgentSpan => span.kind === "agent");
const sumOf = (body: Body) => agentsOf(body).reduce((sum, agent) => sum + (agent.cost_usd ?? 0), 0);
const runNames = ({ spans }: Body) =>
  spans.filter((span) => span.kind === "run").map((span) => span.name);

const basisOf = ({ spans }: Body) =>
  Object.fromEntries(
    spans
      .filter((span): span is RunSpan => span.kind === "run")
      .map(({ name, cost_basis: basis }) => [
        name,
        basis && Object.fromEntries(basis.map((row) => [row.basis, row.cost_usd])),
      ]),
  );

describe("自動の回", () => {
  it("同時に動いた本体と 2 つのサブエージェントを、別のスパンにし、費用を混ぜない", async () => {
    await env.DB.batch([
      pull(ISSUE),
      ...claimRun({ run: 1, job: "implement", session: "auto", repository: UPPER }),
      event("auto", [1, 10], { usd: 1 }),
      event("auto", [2, 8], { usd: 2, agent: "a" }),
      event("auto", [2, 8], { usd: 4, agent: "b", parent: "a" }),
      event("auto", [8, 9], { usd: 8, agent: "b", parent: "a" }),
      tool("auto", [3, 4], "Read", { agent: "a" }),
      tool("auto", [3, 4], "Bash", { agent: "b", parent: "a", success: 0 }),
      event("auto", [2, 9], { name: "subagent_completed", agent: "a" }),
    ]);
    const body = await read();
    const main = "agent:auto:main";
    const a = "agent:auto:subagent:a";
    const b = "agent:auto:subagent:b";
    expect(
      agentsOf(body).map((s) => [s.id, s.parent_id, s.role, s.cost_usd, s.ai_calls, s.tool_calls]),
    ).toEqual([
      [main, "run:auto", "main", 1, 1, 0],
      [a, main, "unknown", 2, 1, 1],
      [b, a, "unknown", 12, 2, 1],
    ]);
    expect(agentsOf(body)[1]).toMatchObject({ model: "model-a", start: at(2), end: at(9) });
    expect(body.spans[0]).toMatchObject({
      kind: "run",
      name: "implement",
      parent_id: null,
      result: "success",
    });
    expect(
      body.spans.filter((s) => s.kind === "tool").map((s) => [s.name, s.parent_id, s.result]),
    ).toEqual([
      ["Read", a, "success"],
      ["Bash", b, "failure"],
    ]);
    expect(body.cost_usd).toBe(15);
  });

  it("費用の合計は、PR が閉じる前に頼んで取れた回の合計と同じ", async () => {
    await env.DB.batch([
      pull(ISSUE, at(30)),
      ...claimRun({ run: 1, job: "refine", session: "first" }),
      ...claimRun({ run: 2, job: "implement", session: "second", requested: at(5) }),
      ...claimRun({ run: 3, job: "implement", session: "after-merge", requested: at(31) }),
      ...claimRun({ run: 4, job: "fix", session: "refused", claimed: 0 }),
      event("first", [1, 2], { usd: 0.1 }),
      event("second", [6, 7], { usd: 0.2 }),
      event("second", [6, 7], { usd: 0.4, nameless: true }),
      event("after-merge", [32, 33], { usd: 10 }),
      event("refused", [1, 2], { usd: 20 }),
      event("elsewhere", [1, 2], { usd: 40 }),
    ]);
    const body = await read();
    expect(runNames(body)).toEqual(["refine", "implement"]);
    const [costs] = await rows<{ usd: number }>(
      `SELECT SUM(cost_usd) AS usd FROM run_costs WHERE issue = ${ISSUE} AND run IN (1, 2)`,
    );
    expect(sumOf(body)).toBeCloseTo(costs?.usd ?? Number.NaN, 5);
    expect(body.cost_usd).toBeCloseTo(0.7, 5);
    expect(basisOf(body)).toEqual({ refine: null, implement: null });
  });
});

describe("人と進めた PR", () => {
  /** 作業と PR を行き来したセッションと、--pr で前の PR に戻っただけのセッション */
  const mixed = () => [
    pull(null, at(30)),
    work({ session: "s1", minute: 2 }),
    made({ session: "s1", pr: PR, minute: 10 }),
    made({ session: "s1", pr: 8, minute: 20 }),
    work({ session: "s1", minute: 25, pr: PR }),
    work({ session: "s1", minute: 40 }),
    made({ session: "s1", pr: 9, minute: 45, repository: "acme/other" }),
    work({ session: "s2", minute: 1, pr: PR }),
  ];
  const minutes = [1, 5, 10, 11, 20, 24, 25, 35, 41, 46];

  it("費用の合計は session_pull_costs と同じで、マージの後の分も入る", async () => {
    await env.DB.batch([
      ...mixed(),
      ...minutes.map((minute, i) => event("s1", [minute - 1, minute], { usd: 2 ** i })),
      event("s2", [3, 4], { usd: 0.5, agent: "a" }),
    ]);
    const body = await read();
    const [costs] = await rows<{ cost_usd: number }>(
      `SELECT cost_usd FROM session_pull_costs WHERE pr = ${PR}`,
    );
    // 1・5・10 分は次に作った PR、25・35 分は名指しした PR の分
    expect(costs?.cost_usd).toBe(1 + 2 + 4 + 64 + 128 + 0.5);
    expect(sumOf(body)).toBeCloseTo(costs?.cost_usd ?? Number.NaN, 5);
    expect(body.cost_usd).toBeCloseTo(costs?.cost_usd ?? Number.NaN, 5);
    expect(new Set(runNames(body))).toEqual(new Set(["s1", "s2"]));
  });

  it("セッションごとの費用を、ビューの根拠のとおりに分け、合計はそのセッションのエージェントの費用と同じ", async () => {
    await env.DB.batch([
      ...mixed(),
      // s3 は PR を作らない作業の後に作り、s4 は作業を伝えていない
      work({ session: "s3", minute: 1 }),
      work({ session: "s3", minute: 5 }),
      made({ session: "s3", pr: PR, minute: 10 }),
      made({ session: "s4", pr: PR, minute: 10 }),
      ...minutes.map((minute, i) => event("s1", [minute - 1, minute], { usd: 2 ** i })),
      event("s2", [3, 4], { usd: 0.5, agent: "a" }),
      event("s3", [2, 3], { usd: 0.25, agent: "a" }),
      event("s3", [6, 7], { usd: 0.125 }),
      event("s3", [6, 7], { usd: 0.125, agent: "a" }),
      tool("s3", [6, 7], "Read"),
      event("s4", [2, 3], { usd: 0.0625 }),
    ]);
    const body = await read();
    expect(basisOf(body)).toEqual({
      s1: { "same-work": 1 + 2 + 4, named: 64 + 128 },
      s2: { named: 0.5 },
      s3: { "later-work": 0.25, "same-work": 0.25 },
      s4: { "time-only": 0.0625 },
    });
    for (const [session, basis] of Object.entries(basisOf(body))) {
      const own = agentsOf(body).filter((agent) => agent.id.startsWith(`agent:${session}:`));
      const total = own.reduce((sum, agent) => sum + (agent.cost_usd ?? 0), 0);
      const parts = Object.values(basis ?? {}).reduce<number>((sum, usd) => sum + (usd ?? 0), 0);
      expect(parts).toBeCloseTo(total, 5);
    }
    const [costs] = await rows<Record<string, number>>(
      `SELECT named_usd, same_work_usd, later_work_usd, time_only_usd FROM session_pull_costs WHERE pr = ${PR}`,
    );
    expect(costs).toEqual({
      named_usd: 192.5,
      same_work_usd: 7.25,
      later_work_usd: 0.25,
      time_only_usd: 0.0625,
    });
  });

  it("道具は、同じ時刻の API の呼び出しと同じ PR に入れる", async () => {
    await env.DB.batch([
      ...mixed(),
      ...minutes.flatMap((minute) => [
        event("s1", [minute, minute], { usd: 1 }),
        tool("s1", [minute, minute], "Read"),
      ]),
    ]);
    const { spans } = await read();
    const times = (kind: string) => spans.filter((s) => s.kind === kind).map((s) => s.end);
    expect(times("tool")).toEqual(times("ai_call"));
    expect(times("tool")).toHaveLength(5);
  });

  it("同じ時刻に終わった 2 つの呼び出しを、二重に数えない", async () => {
    await env.DB.batch([
      pull(null),
      made({ session: "s1", pr: PR, minute: 10 }),
      event("s1", [1, 5], { usd: 1, agent: "a" }),
      event("s1", [2, 5], { usd: 2, agent: "b" }),
    ]);
    const body = await read();
    expect(body.cost_usd).toBe(3);
    expect(body.spans.filter((s) => s.kind === "ai_call")).toHaveLength(2);
  });

  it("費用の合計に入れた後も、記録が残っている間は同じものを出す", async () => {
    await env.DB.batch(mixed());
    const before = await read();
    await env.DB.prepare("UPDATE otel_totals_until SET until = ?")
      .bind(NOW + 1)
      .run();
    expect(await read()).toEqual(before);
  });

  it("/claim を呼んだセッションは、人と進めた分に入れない", async () => {
    await env.DB.batch([
      pull(null),
      made({ session: "auto", pr: PR, minute: 10 }),
      ...claimRun({ run: 1, job: "implement", session: "auto", claimed: 0 }),
      event("auto", [1, 5], { usd: 1 }),
    ]);
    expect((await read()).spans).toEqual([]);
  });
});

it("自動の回と人と進めた分の両方がある PR では、両方を返す", async () => {
  await env.DB.batch([
    pull(ISSUE),
    ...claimRun({ run: 1, job: "implement", session: "auto" }),
    made({ session: "s1", pr: PR, minute: 10 }),
    event("auto", [1, 2], { usd: 1 }),
    event("s1", [3, 4], { usd: 2 }),
  ]);
  const body = await read();
  expect(runNames(body)).toEqual(["implement", "s1"]);
  expect(basisOf(body)).toEqual({ implement: null, s1: { "time-only": 2 } });
  expect(body.cost_usd).toBe(3);
});

/** 手元のレビュー役の合否。at は終わりの何分か */
const review = (
  minute: number,
  verdict: "stop" | "pass",
  over: { pr?: number; kind?: string; name?: string } = {},
) =>
  insert("local_findings", {
    repository: UPPER,
    pr: over.pr ?? PR,
    clone: "c",
    kind: over.kind ?? "review",
    name: over.name ?? "prereview",
    verdict,
    head: "abc1234",
    output: "body-of-review",
    at: at(minute) + 1000,
    received_at: NOW,
  });
const ended = (session: string, span: [number, number], o: Event = {}) =>
  event(session, span, { name: "subagent_completed", ...o });
const rolesOf = (body: Body) =>
  Object.fromEntries(agentsOf(body).map((s) => [s.id, [s.role, s.result]]));

describe("レビューの役目", () => {
  it("この PR のレビューの記録と合うサブエージェントだけをレビューにし、指摘の本文は返さない", async () => {
    await env.DB.batch([
      pull(ISSUE),
      ...claimRun({ run: 1, job: "implement", session: "auto" }),
      ...["a", "b", "c", "d"].map((agent, i) => ended("auto", [i, i + 1], { agent })),
      review(1, "stop"),
      review(2, "pass"),
      review(3, "stop", { kind: "check" }),
      review(4, "stop", { pr: 8 }),
    ]);
    const body = await read();
    expect(rolesOf(body)).toEqual({
      "agent:auto:main": ["main", null],
      "agent:auto:subagent:a": ["review", "rejected"],
      "agent:auto:subagent:b": ["review", "success"],
      "agent:auto:subagent:c": ["unknown", null],
      "agent:auto:subagent:d": ["unknown", null],
    });
    expect(JSON.stringify(body)).not.toContain("body-of-review");
  });

  it("自己レビューの記録では、レビューにせず、レビュー役の合否も変えない", async () => {
    await env.DB.batch([
      pull(ISSUE),
      ...claimRun({ run: 1, job: "implement", session: "auto" }),
      ...["a", "b"].map((agent, i) => ended("auto", [i, i + 1], { agent })),
      review(1, "pass"),
      review(1, "stop", { name: "self-review" }),
      review(2, "stop", { name: "self-review" }),
    ]);
    expect(rolesOf(await read())).toEqual({
      "agent:auto:main": ["main", null],
      "agent:auto:subagent:a": ["review", "success"],
      "agent:auto:subagent:b": ["unknown", null],
    });
  });

  it("ほかの PR に分けたサブエージェントも、同じ記録に合えば数え、どちらとも決めない", async () => {
    await env.DB.batch([
      pull(null),
      made({ session: "s1", pr: PR, minute: 10 }),
      made({ session: "s1", pr: 8, minute: 20 }),
      ended("s1", [5, 10], { agent: "a" }),
      ended("s1", [5, 10 + 1 / 60], { agent: "of-other-pull" }),
      review(10, "stop"),
    ]);
    expect(rolesOf(await read())).toEqual({
      "agent:s1:main": ["main", null],
      "agent:s1:subagent:a": ["unknown", null],
    });
  });
});

it("agent_id の無い記録は、時刻で結んだと分かる値を付け、費用の合計を変えない", async () => {
  await env.DB.batch([
    pull(ISSUE),
    ...claimRun({ run: 1, job: "implement", session: "auto" }),
    event("auto", [1, 2], { usd: 1 }),
    ended("auto", [2, 6]),
    ended("auto", [4, 8]),
    event("auto", [2, 3], { usd: 2, nameless: true }),
    event("auto", [4, 5], { usd: 4, nameless: true }),
    event("auto", [9, 10], { usd: 8, nameless: true }),
  ]);
  const body = await read();
  expect(agentsOf(body).map((s) => [s.name, s.cost_usd, s.cost_estimate, s.ai_calls])).toEqual([
    ["main", 1, null, 1],
    ["unknown-subagent", 8, null, 3],
    ["subagent", 4, "time-shared", 0],
    ["subagent", 2, "time-shared", 0],
  ]);
  const [costs] = await rows<{ usd: number }>(
    `SELECT SUM(cost_usd) AS usd FROM run_costs WHERE issue = ${ISSUE}`,
  );
  expect(costs?.usd).toBe(15);
  expect(sumOf(body)).toBe(15);
  expect(body.cost_usd).toBe(15);
});

describe("会話で進めた PR の衝突を直した回", () => {
  const fixed = () => [
    ...claimRun({ run: 1, job: "fix", session: "auto", issue: PR }),
    made({ session: "s1", pr: PR, minute: 10 }),
    event("auto", [12, 13], { usd: 10 }),
    event("s1", [3, 4], { usd: 1 }),
  ];

  it("台帳に PR の番号で載っていても、会話の分と一緒に返す", async () => {
    await env.DB.batch([pull(null), ...fixed()]);
    const body = await read();
    expect(new Set(runNames(body))).toEqual(new Set(["fix", "s1"]));
    expect(body.cost_usd).toBe(11);
  });

  it("PR の記録が無ければ、Issue の番号かもしれないので、回を引かない", async () => {
    await env.DB.batch(fixed());
    expect(runNames(await read())).toEqual(["s1"]);
  });
});

it("上限を超えたら、落とした数を返し、費用と回数は落とす前のままにする", async () => {
  await env.DB.batch([
    pull(ISSUE),
    ...claimRun({ run: 1, job: "implement", session: "auto" }),
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100)
       INSERT INTO otel_events (id, name, at, session_id, duration_ms, model, cost_usd, attributes,
         attribute_keys, resource, resource_keys, received_at)
       SELECT 'many-' || i, 'claude_code.api_request', ?1 + i, 'auto', 0, 'model-a', 0.5, '{}', '[]',
         '{}', '[]', ?1 FROM n`,
    ).bind(OPENED),
  ]);
  const body = await read();
  expect(body.spans).toHaveLength(2000);
  // 回と本体の 2 つは残すので、呼び出しは 1,998 個まで
  expect(body.dropped_spans).toBe(102);
  expect(body.spans.at(-1)?.end).toBe(OPENED + 1998);
  expect(body.cost_usd).toBe(1050);
  expect(agentsOf(body)[0]).toMatchObject({ ai_calls: 2100, cost_usd: 1050 });
});

it("道具は名前だけを返し、入力・プロンプト・コマンドの本文は、記録に紛れていても返さない", async () => {
  const text = "body-of-tool";
  const extra = { tool_input: text, prompt: text, tool_parameters: text, command: text };
  await env.DB.batch([
    pull(ISSUE),
    ...claimRun({ run: 1, job: "implement", session: "auto" }),
    made({ session: "s1", pr: PR, minute: 10 }),
    event("auto", [1, 2], { usd: 1, extra }),
    tool("auto", [2, 3], "Bash", { extra }),
    event("s1", [1, 2], { usd: 1, extra }),
    tool("s1", [2, 3], "Bash", { extra }),
  ]);
  const body = await read();
  expect(JSON.stringify(body)).not.toContain(text);
  const tools = body.spans.filter((span) => span.kind === "tool");
  expect(tools).toHaveLength(2);
  expect(new Set(Object.keys(tools[0] ?? {}))).toEqual(
    new Set(["end", "id", "kind", "name", "parent_id", "result", "start"]),
  );
});
