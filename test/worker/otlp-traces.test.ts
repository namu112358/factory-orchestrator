import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import spansByIssue from "../../queries/otel-spans-by-issue.sql?raw";
import { MAX_RECORDS } from "../../src/telemetry/core/otlp.ts";
import { handleOtlpTraces, MAX_OTLP_BODY, type OtlpEnv } from "../../src/telemetry/otlp.ts";

const URL_BASE = "https://worker.example";
/** テストだけの鍵（本物ではない） */
const OTLP_KEY = "test-otlp-key";
const otlpEnv: OtlpEnv = { ...env, OTLP_KEY };
const SECRET = "プロンプトに書いた秘密の文-ZQX81";
const T = Date.UTC(2026, 11, 15, 1, 0, 0);

const str = (key: string, v: string) => ({ key, value: { stringValue: v } });
const int = (key: string, v: number) => ({ key, value: { intValue: String(v) } });

let seq = 0;
/** テストごとに重ならない ID（16 進） */
const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");
const newTrace = () => hex(Date.now() * 1000 + ++seq, 32);
const newSession = () => `session-traces-${Date.now()}-${++seq}`;

/** opentelemetry-proto の examples/trace.json の形に、Claude Code の名前と属性を入れたもの */
function traces(spans: unknown[], resource: unknown[] = []) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [str("service.name", "claude-code"), ...resource] },
        scopeSpans: [{ scope: { name: "com.anthropic.claude_code.tracing" }, spans }],
      },
    ],
  };
}

const span = (
  trace: string,
  id: number,
  parent: number | null,
  name: string,
  session: string,
  attributes: unknown[] = [],
  o: Record<string, unknown> = {},
) => ({
  traceId: trace,
  spanId: hex(id, 16),
  ...(parent === null ? {} : { parentSpanId: hex(parent, 16) }),
  name,
  kind: 1,
  startTimeUnixNano: `${T + id}000000`,
  endTimeUnixNano: `${T + id + 250}000000`,
  attributes: [str("session.id", session), ...attributes],
  status: {},
  ...o,
});

function request(body: string, o: { key?: string | null; type?: string; encoding?: string } = {}) {
  const headers: Record<string, string> = { "content-type": o.type ?? "application/json" };
  const key = o.key === undefined ? OTLP_KEY : o.key;
  if (key !== null) headers.authorization = `Bearer ${key}`;
  if (o.encoding) headers["content-encoding"] = o.encoding;
  return new Request(`${URL_BASE}/otlp/v1/traces`, { method: "POST", headers, body });
}

const post = (payload: unknown, o?: Parameters<typeof request>[1], e: OtlpEnv = otlpEnv) =>
  handleOtlpTraces(request(JSON.stringify(payload), o), e);

const spansOf = async (trace: string) =>
  (
    await env.DB.prepare("SELECT * FROM otel_spans WHERE trace_id = ? ORDER BY span_id")
      .bind(trace)
      .all<Record<string, unknown>>()
  ).results;

describe("POST /otlp/v1/traces の鍵と形", () => {
  it("鍵が無い・違う・OTLP_KEY が空なら 401 で、何も入れない", async () => {
    const trace = newTrace();
    const payload = traces([span(trace, 1, null, "claude_code.interaction", newSession())]);
    expect((await post(payload, { key: null })).status).toBe(401);
    expect((await post(payload, { key: "wrong-key" })).status).toBe(401);
    expect((await post(payload, {}, { ...env, OTLP_KEY: "" })).status).toBe(401);
    expect((await post(payload, {}, env)).status).toBe(401);
    expect(await spansOf(trace)).toEqual([]);
  });

  it("入り口の道からも届く（鍵の無い env は 401）。GET は 405", async () => {
    const res = await exports.default.fetch(request(JSON.stringify(traces([]))));
    expect(res.status, "テストの env に OTLP_KEY は無いので断る").toBe(401);
    const get = await exports.default.fetch(`${URL_BASE}/otlp/v1/traces`);
    expect(get.status).toBe(405);
  });

  it("protobuf・圧縮は 415", async () => {
    const proto = await handleOtlpTraces(
      request("\u000A\u0000", { type: "application/x-protobuf" }),
      otlpEnv,
    );
    expect(proto.status).toBe(415);
    expect((await post(traces([]), { encoding: "gzip" })).status).toBe(415);
  });

  it("JSON でない・形の合わない本文は 400、大きすぎる本文・スパンが多すぎる本文は 413", async () => {
    expect((await handleOtlpTraces(request("{"), otlpEnv)).status).toBe(400);
    expect((await post({ resourceSpans: {} })).status).toBe(400);
    expect((await post({ resourceSpans: [{ scopeSpans: [{ spans: [1] }] }] })).status).toBe(400);
    expect((await post([])).status).toBe(400);
    const big = JSON.stringify({ resourceSpans: [], pad: "x".repeat(MAX_OTLP_BODY) });
    expect((await handleOtlpTraces(request(big), otlpEnv)).status).toBe(413);

    const trace = newTrace();
    const session = newSession();
    const many = traces(
      Array.from({ length: MAX_RECORDS + 1 }, (_, i) =>
        span(trace, i + 1, null, "claude_code.tool", session),
      ),
    );
    expect((await post(many)).status).toBe(413);
    expect(await spansOf(trace)).toEqual([]);
  });
});

describe("POST /otlp/v1/traces の残し方", () => {
  it("Claude Code のスパンが 1 つ 1 行で残り、ExportTraceServiceResponse を返す", async () => {
    const trace = newTrace();
    const session = newSession();
    const response = await post(
      traces(
        [
          span(trace, 1, null, "claude_code.interaction", session, [int("user_prompt_length", 30)]),
          span(
            trace,
            2,
            1,
            "claude_code.llm_request",
            session,
            [
              str("model", "model-x"),
              int("input_tokens", 1000),
              int("output_tokens", 200),
              int("cache_read_tokens", 50),
              int("cache_creation_tokens", 10),
              str("stop_reason", "end_turn"),
              int("ttft_ms", 800),
              str("success", "true"),
            ],
            { status: { code: 1 } },
          ),
          span(
            trace,
            3,
            1,
            "claude_code.tool",
            session,
            [str("tool_name", "Bash"), str("success", "false"), str("error_class", "ShellError")],
            { status: { code: 2, message: SECRET } },
          ),
        ],
        [int("factory.issue", 4701), int("factory.round", 1), str("ccr.session.id", "ccr-1")],
      ),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});

    const rows = await spansOf(trace);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      id: `${trace}:${hex(1, 16)}`,
      trace_id: trace,
      span_id: hex(1, 16),
      parent_span_id: null,
      name: "claude_code.interaction",
      start_at: T + 1,
      end_at: T + 251,
      duration_ms: 250,
      status: "unset",
      session_id: session,
      ccr_session_id: "ccr-1",
      issue: 4701,
      run: 1,
    });
    expect(JSON.parse(rows[0].attributes as string)).toMatchObject({ user_prompt_length: 30 });
    expect(rows[1]).toMatchObject({
      parent_span_id: hex(1, 16),
      name: "claude_code.llm_request",
      status: "ok",
      model: "model-x",
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 50,
      cache_creation_tokens: 10,
      success: 1,
    });
    expect(JSON.parse(rows[1].attributes as string)).toMatchObject({
      stop_reason: "end_turn",
      ttft_ms: 800,
    });
    expect(rows[2]).toMatchObject({
      name: "claude_code.tool",
      status: "error",
      tool_name: "Bash",
      success: 0,
    });
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });

  it("同じスパンを 2 回受けても行が増えない（ID の無いスパンは中身で 1 行にまとめる）", async () => {
    const trace = newTrace();
    const session = newSession();
    const payload = traces([
      span(trace, 1, null, "claude_code.interaction", session),
      span(trace, 2, 1, "claude_code.tool", session, [str("tool_name", "Read")]),
      { name: "no-ids", attributes: [str("session.id", session)] },
    ]);
    expect((await post(payload)).status).toBe(200);
    expect((await post(payload)).status).toBe(200);
    expect(await spansOf(trace)).toHaveLength(2);
    const hashed = await env.DB.prepare(
      "SELECT id FROM otel_spans WHERE session_id = ? AND trace_id IS NULL",
    )
      .bind(session)
      .all<{ id: string }>();
    expect(hashed.results).toHaveLength(1);
    expect(hashed.results[0].id).toMatch(/^h:[0-9a-f]{64}$/u);
  });

  it("本文に当たる属性と、events の中の道具の出力は値を残さない（属性の名前と events の名前は残る）", async () => {
    const trace = newTrace();
    const session = newSession();
    expect(
      (
        await post(
          traces(
            [
              span(trace, 1, null, "claude_code.interaction", session, [
                str("user_prompt", SECRET),
              ]),
              span(
                trace,
                2,
                1,
                "claude_code.tool.execution",
                session,
                [
                  str("tool_name", "Bash"),
                  str("tool_input", JSON.stringify({ command: SECRET })),
                  str("full_command", SECRET),
                  str("file_path", `/work/${SECRET}.ts`),
                  str("user.email", "x@example.com"),
                ],
                {
                  events: [
                    {
                      name: "tool.output",
                      timeUnixNano: `${T}000000`,
                      attributes: [str("output", SECRET), str("bash_output", SECRET)],
                    },
                  ],
                },
              ),
              span(trace, 3, 1, "claude_code.tool.blocked_on_user", session, [
                str("decision", "accept"),
              ]),
            ],
            [str("user.id", "uid-PERSON")],
          ),
        )
      ).status,
    ).toBe(200);
    const rows = await spansOf(trace);
    expect(rows).toHaveLength(3);
    const dump = JSON.stringify(rows);
    for (const word of [SECRET, "x@example.com", "PERSON", "user.", "bash_output"]) {
      expect(dump, `${word} が残らない`).not.toContain(word);
    }
    expect(JSON.parse(rows[0].attribute_keys as string)).toEqual(["session.id", "user_prompt"]);
    expect(JSON.parse(rows[1].attribute_keys as string)).toEqual([
      "file_path",
      "full_command",
      "session.id",
      "tool_input",
      "tool_name",
    ]);
    expect(JSON.parse(rows[1].attributes as string)).toEqual({
      "session.id": session,
      tool_name: "Bash",
    });
    expect(JSON.parse(rows[1].event_names as string)).toEqual(["tool.output"]);
    expect(JSON.parse(rows[2].attributes as string)).toMatchObject({ decision: "accept" });
  });

  it("スパンからは、オーケストレーターへ生存を渡さない（受け箱に入れない）", async () => {
    const trace = newTrace();
    const resource = [int("factory.issue", 4702), int("factory.round", 1)];
    const response = await post(
      traces([span(trace, 1, null, "claude_code.tool", newSession())], resource),
    );
    expect(response.status).toBe(200);
    const n = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM director_inbox WHERE delivery_id LIKE 'otlp:4702:%'",
    ).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe("queries/otel-spans-by-issue.sql（Issue と回ごとのスパン）", () => {
  it("/claim で回を取れたセッションに結び、名前ごとに数・時間・トークン・失敗を足す", async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM otel_spans"),
      env.DB.prepare("DELETE FROM routine_claims"),
    ]);
    const claim = (id: string, issue: number, run: number, claimed: boolean, session: string) =>
      env.DB.prepare(
        `INSERT INTO routine_claims (repository, id, issue, run, job, claimed, received_at, session_id)
         VALUES (?, ?, ?, ?, 'implement', ?, ?, ?)`,
      ).bind(env.GITHUB_REPOSITORY, id, issue, run, Number(claimed), T, session);
    await env.DB.batch([
      claim("c1", 7, 1, true, "s-a"),
      // 同じセッションが同じ回を 2 度取っても、足し過ぎない
      claim("c2", 7, 1, true, "s-a"),
      claim("c3", 7, 2, true, "s-b"),
      // 取れなかったセッションのスパンは結ばない
      claim("c4", 8, 1, false, "s-c"),
    ]);
    const t1 = hex(1, 32);
    const t2 = hex(2, 32);
    const payload = traces([
      span(t1, 1, null, "claude_code.interaction", "s-a"),
      span(t1, 2, 1, "claude_code.llm_request", "s-a", [
        int("input_tokens", 100),
        int("output_tokens", 10),
        int("cache_read_tokens", 5),
      ]),
      span(t1, 3, 1, "claude_code.llm_request", "s-a", [int("input_tokens", 200)], {
        endTimeUnixNano: `${T + 3 + 1000}000000`,
        status: { code: 2 },
      }),
      span(t2, 4, null, "claude_code.interaction", "s-a"),
      span(t2, 5, 4, "claude_code.tool", "s-a", [str("success", "false")]),
      span(hex(3, 32), 6, null, "claude_code.interaction", "s-b"),
      span(hex(4, 32), 7, null, "claude_code.interaction", "s-c"),
      span(hex(5, 32), 8, null, "claude_code.interaction", "s-unknown"),
    ]);
    expect((await post(payload)).status).toBe(200);

    const result = (await env.DB.prepare(spansByIssue).all()).results;
    const base = {
      repository: env.GITHUB_REPOSITORY,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
    };
    expect(result).toEqual([
      {
        ...base,
        issue: 7,
        run: 1,
        name: "claude_code.interaction",
        spans: 2,
        traces: 2,
        duration_ms: 500,
        max_duration_ms: 250,
        cache_creation_tokens: 0,
        errors: 0,
        first_at: T + 1,
        last_at: T + 4,
      },
      {
        repository: env.GITHUB_REPOSITORY,
        issue: 7,
        run: 1,
        name: "claude_code.llm_request",
        spans: 2,
        traces: 1,
        duration_ms: 1250,
        max_duration_ms: 1000,
        input_tokens: 300,
        output_tokens: 10,
        cache_read_tokens: 5,
        cache_creation_tokens: 0,
        errors: 1,
        first_at: T + 2,
        last_at: T + 3,
      },
      {
        ...base,
        issue: 7,
        run: 1,
        name: "claude_code.tool",
        spans: 1,
        traces: 1,
        duration_ms: 250,
        max_duration_ms: 250,
        cache_creation_tokens: 0,
        errors: 1,
        first_at: T + 5,
        last_at: T + 5,
      },
      {
        ...base,
        issue: 7,
        run: 2,
        name: "claude_code.interaction",
        spans: 1,
        traces: 1,
        duration_ms: 250,
        max_duration_ms: 250,
        cache_creation_tokens: 0,
        errors: 0,
        first_at: T + 6,
        last_at: T + 6,
      },
    ]);
  });
});
