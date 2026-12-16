import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import costByIssue from "../../queries/otel-cost-by-issue.sql?raw";
import stopReasons from "../../queries/otel-stop-reasons.sql?raw";

// 問い合わせは queries/*.sql をそのまま流す（ここには書き写さない）。期待の値は、下の見本の行から手で計算したもの。
const run = async <T = Record<string, unknown>>(sql: string): Promise<T[]> =>
  (await env.DB.prepare(sql).all<T>()).results;

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM otel_events").run();
});

let seq = 0;

/** otel_events の 1 行（受け口が入れる形の、問い合わせに要る列だけ） */
const event = (o: {
  name: string;
  at: number;
  issue?: number | null;
  run?: number | null;
  session?: string;
  ccr?: string | null;
  tool?: string;
  success?: boolean;
  errorType?: string;
  decision?: string;
  source?: string;
  status?: number;
  model?: string;
  cost?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheCreation?: number;
}) =>
  env.DB.prepare(
    `INSERT INTO otel_events
       (id, name, at, session_id, ccr_session_id, issue, run, tool_name, success, error_type,
        decision, decision_source,
        status_code, model, cost_usd, input_tokens, output_tokens, cache_read_tokens,
        cache_creation_tokens, attributes, attribute_keys, resource, resource_keys, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '[]', '{}', '[]', ?)`,
  ).bind(
    `e-${++seq}`,
    o.name,
    o.at,
    o.session ?? "s1",
    o.ccr ?? null,
    o.issue ?? null,
    o.run ?? null,
    o.tool ?? null,
    o.success === undefined ? null : Number(o.success),
    o.errorType ?? null,
    o.decision ?? null,
    o.source ?? null,
    o.status ?? null,
    o.model ?? null,
    o.cost ?? null,
    o.input ?? null,
    o.output ?? null,
    o.cacheRead ?? null,
    o.cacheCreation ?? null,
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
        // 記録を直に入れたので、リポジトリの列は既定の値（Issue #135）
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
        // 記録を直に入れたので、リポジトリの列は既定の値（Issue #135）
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
        // 記録を直に入れたので、リポジトリの列は既定の値（Issue #135）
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
        // 記録を直に入れたので、リポジトリの列は既定の値（Issue #135）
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
        // 記録を直に入れたので、リポジトリの列は既定の値（Issue #135）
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
        // 記録を直に入れたので、リポジトリの列は既定の値（Issue #135）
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
        // 記録を直に入れたので、リポジトリの列は既定の値（Issue #135）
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
        // 記録を直に入れたので、リポジトリの列は既定の値（Issue #135）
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
