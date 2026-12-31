import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Delivery } from "../../src/director/contract.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import { forwardPending } from "../../src/ingest/forward.ts";
import type { SessionRun } from "../../src/telemetry/core/axiom.ts";
import { MAX_RECORDS } from "../../src/telemetry/core/otlp.ts";
import {
  handleOtlpLogs,
  handleOtlpMetrics,
  MAX_OTLP_BODY,
  type OtlpEnv,
} from "../../src/telemetry/otlp.ts";
import { Factory } from "./support/factory.ts";
import { start } from "./support/plan-flow.ts";

const URL_BASE = "https://worker.example";
/** テストだけの鍵（本物ではない） */
const OTLP_KEY = "test-otlp-key";
const otlpEnv: OtlpEnv = { ...env, OTLP_KEY };
/** 受け口がオーケストレーターへ渡した出来事を控える env（オーケストレーターには届けない） */
const handed: Delivery[] = [];
const capturingEnvWith = (sessionRun: SessionRun | null): OtlpEnv => ({
  ...otlpEnv,
  DIRECTOR: {
    getByName: () => ({
      sessionRun: () => Promise.resolve(sessionRun),
      owner: () => Promise.resolve("unknown"),
      receive: (d: Delivery) =>
        promiseOf(() => {
          handed.push(d);
          return { duplicate: false, accepted: true };
        }),
    }),
  } as unknown as Env["DIRECTOR"],
});
const capturingEnv = capturingEnvWith(null);
const handedLike = (prefix: string) => handed.filter((d) => d.deliveryId.startsWith(prefix));
const SECRET = "プロンプトに書いた秘密の文-ZQX81";
const T = Date.UTC(2026, 11, 15, 1, 0, 0);

const str = (key: string, v: string) => ({ key, value: { stringValue: v } });
const int = (key: string, v: number) => ({ key, value: { intValue: String(v) } });
const dbl = (key: string, v: number) => ({ key, value: { doubleValue: v } });

let sessionSeq = 0;
const newSession = () => `session-otlp-${Date.now()}-${++sessionSeq}`;

/** opentelemetry-proto の examples/logs.json の形に、Claude Code の名前と属性を入れたもの */
function logs(records: unknown[], resource: unknown[] = []) {
  return {
    resourceLogs: [
      {
        resource: { attributes: [str("service.name", "claude-code"), ...resource] },
        scopeLogs: [{ scope: { name: "com.anthropic.claude_code.events" }, logRecords: records }],
      },
    ],
  };
}

const record = (name: string, session: string, sequence: number, attributes: unknown[]) => ({
  timeUnixNano: `${T + sequence}000000`,
  body: { stringValue: `claude_code.${name}` },
  attributes: [
    str("event.name", name),
    str("session.id", session),
    str("prompt.id", "prompt-1"),
    int("event.sequence", sequence),
    ...attributes,
  ],
});

function request(
  path: string,
  body: string,
  o: { key?: string | null; type?: string; encoding?: string } = {},
) {
  const headers: Record<string, string> = { "content-type": o.type ?? "application/json" };
  const key = o.key === undefined ? OTLP_KEY : o.key;
  if (key !== null) headers.authorization = `Bearer ${key}`;
  if (o.encoding) headers["content-encoding"] = o.encoding;
  return new Request(`${URL_BASE}${path}`, { method: "POST", headers, body });
}

const postLogs = (payload: unknown, o?: Parameters<typeof request>[2], e: OtlpEnv = otlpEnv) =>
  handleOtlpLogs(request("/otlp/v1/logs", JSON.stringify(payload), o), e);
const postMetrics = (payload: unknown, o?: Parameters<typeof request>[2]) =>
  handleOtlpMetrics(request("/otlp/v1/metrics", JSON.stringify(payload), o), otlpEnv);

const eventsOf = async (session: string) =>
  (
    await env.DB.prepare("SELECT * FROM otel_events WHERE session_id = ? ORDER BY sequence")
      .bind(session)
      .all<Record<string, unknown>>()
  ).results;

describe("POST /otlp/v1/logs・/otlp/v1/metrics の鍵と形", () => {
  it("鍵が無い・違う・OTLP_KEY が空なら 401 で、何も入れない", async () => {
    const session = newSession();
    const payload = logs([record("tool_result", session, 1, [])]);
    expect((await postLogs(payload, { key: null })).status).toBe(401);
    expect((await postLogs(payload, { key: "wrong-key" })).status).toBe(401);
    expect((await postLogs(payload, {}, { ...env, OTLP_KEY: "" })).status).toBe(401);
    expect((await postLogs(payload, {}, env)).status).toBe(401);
    expect((await postMetrics({}, { key: "wrong-key" })).status).toBe(401);
    expect(await eventsOf(session)).toEqual([]);
  });

  it("入り口の道からも届く（鍵の無い env は 401）。GET は 405", async () => {
    const body = JSON.stringify(logs([]));
    const logsRes = await exports.default.fetch(request("/otlp/v1/logs", body));
    expect(logsRes.status, "テストの env に OTLP_KEY は無いので断る").toBe(401);
    const metricsRes = await exports.default.fetch(request("/otlp/v1/metrics", body));
    expect(metricsRes.status).toBe(401);
    const get = await exports.default.fetch(`${URL_BASE}/otlp/v1/logs`);
    expect(get.status).toBe(405);
  });

  it("protobuf・圧縮は 415", async () => {
    const proto = await handleOtlpLogs(
      request("/otlp/v1/logs", "\u000A\u0000", { type: "application/x-protobuf" }),
      otlpEnv,
    );
    expect(proto.status).toBe(415);
    const metrics = await handleOtlpMetrics(
      request("/otlp/v1/metrics", "\u000A\u0000", { type: "application/x-protobuf" }),
      otlpEnv,
    );
    expect(metrics.status).toBe(415);
    expect((await postLogs(logs([]), { encoding: "gzip" })).status).toBe(415);
  });

  it("JSON でない・形の合わない本文は 400、大きすぎる本文は 413", async () => {
    const notJson = await handleOtlpLogs(request("/otlp/v1/logs", "{"), otlpEnv);
    expect(notJson.status).toBe(400);
    expect((await postLogs({ resourceLogs: {} })).status).toBe(400);
    expect((await postMetrics({ resourceMetrics: [1] })).status).toBe(400);
    const big = JSON.stringify({ resourceLogs: [], pad: "x".repeat(MAX_OTLP_BODY) });
    expect((await handleOtlpLogs(request("/otlp/v1/logs", big), otlpEnv)).status).toBe(413);
  });

  it("本文が小さくても、申告の長さ（content-length）が上限を超えたら 413", async () => {
    const declared = (length: number) => {
      const req = request("/otlp/v1/logs", JSON.stringify(logs([])));
      req.headers.set("content-length", String(length));
      return handleOtlpLogs(req, otlpEnv);
    };
    expect((await declared(MAX_OTLP_BODY)).status).toBe(200);
    expect((await declared(MAX_OTLP_BODY + 1)).status).toBe(413);
  });

  it("記録・点の数が上限を超えたら 413 で、何も入れない", async () => {
    const session = newSession();
    const many = logs(
      Array.from({ length: MAX_RECORDS + 1 }, (_, i) => record("tool_result", session, i, [])),
    );
    expect((await postLogs(many)).status).toBe(413);
    expect(await eventsOf(session)).toEqual([]);
    const points = Array.from({ length: MAX_RECORDS + 1 }, () => ({}));
    const metrics = {
      resourceMetrics: [
        { scopeMetrics: [{ metrics: [{ name: "g", gauge: { dataPoints: points } }] }] },
      ],
    };
    expect((await postMetrics(metrics)).status).toBe(413);
  });
});

describe("POST /otlp/v1/logs の残し方", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  /** 受けた時刻を、分の頭から 10 秒の所に止める（1 分に 1 回の間引きを、分の境に左右されずに確かめる） */
  const freezeNow = () => {
    const now = Math.floor(Date.now() / 60_000) * 60_000 + 10_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    return now;
  };

  it("公式の形の tool_result・tool_decision・api_request が 1 行ずつ残る", async () => {
    const session = newSession();
    const response = await postLogs(
      logs(
        [
          record("tool_result", session, 1, [
            str("tool_name", "Bash"),
            str("success", "false"),
            int("duration_ms", 1500),
            str("error_type", "exit_code"),
            str("decision_type", "accept"),
            str("decision_source", "config"),
          ]),
          record("tool_decision", session, 2, [
            str("tool_name", "Edit"),
            str("decision", "reject"),
            str("source", "user_reject"),
            str("tool_use_id", "toolu-1"),
            str("permission_mode", "default"),
          ]),
          record("api_request", session, 3, [
            str("model", "model-x"),
            dbl("cost_usd", 0.25),
            int("duration_ms", 900),
            int("input_tokens", 1000),
            int("output_tokens", 200),
            int("cache_read_tokens", 50),
            int("cache_creation_tokens", 10),
          ]),
        ],
        [str("ccr.session.id", `ccr-${session}`)],
      ),
    );
    expect(response.status).toBe(200);
    expect(await response.json(), "ExportLogsServiceResponse").toEqual({});

    const rows = await eventsOf(session);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      id: `${session}:1:claude_code.tool_result`,
      name: "claude_code.tool_result",
      at: T + 1,
      ccr_session_id: `ccr-${session}`,
      prompt_id: "prompt-1",
      sequence: 1,
      tool_name: "Bash",
      success: 0,
      duration_ms: 1500,
      error_type: "exit_code",
      decision: "accept",
      decision_source: "config",
      issue: null,
      run: null,
    });
    expect(rows[1]).toMatchObject({
      name: "claude_code.tool_decision",
      tool_name: "Edit",
      decision: "reject",
      decision_source: "user_reject",
      permission_mode: "default",
    });
    expect(rows[2]).toMatchObject({
      name: "claude_code.api_request",
      model: "model-x",
      cost_usd: 0.25,
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 50,
      cache_creation_tokens: 10,
    });
    expect(JSON.parse(rows[1].attributes as string)).toMatchObject({ tool_use_id: "toolu-1" });
  });

  it("断っていない許可の判定（tool_decision）とフックの始まり・終わりの印は残さない。断ったもの・ほかの種類は残す（Issue #271）", async () => {
    const session = newSession();
    const response = await postLogs(
      logs([
        record("hook_execution_start", session, 0, [str("hook_event", "PreToolUse")]),
        record("tool_decision", session, 1, [str("tool_name", "Bash"), str("decision", "accept")]),
        record("tool_decision", session, 2, [str("tool_name", "Edit"), str("decision", "reject")]),
        record("tool_decision", session, 3, [str("tool_name", "Read")]),
        record("tool_result", session, 4, [str("tool_name", "Bash"), str("success", "true")]),
        record("user_prompt", session, 5, []),
        record("hook_execution_complete", session, 6, [str("hook_event", "PreToolUse")]),
      ]),
    );
    expect(response.status).toBe(200);
    expect(await response.json(), "書かなかった記録は落としたものに数えない").toEqual({});
    const rows = await eventsOf(session);
    expect(rows.map((r) => [r.sequence, r.name, r.decision])).toEqual([
      [2, "claude_code.tool_decision", "reject"],
      [4, "claude_code.tool_result", null],
      [5, "claude_code.user_prompt", null],
    ]);
    const sessionRow = await env.DB.prepare("SELECT first_at FROM sessions WHERE session_id = ?")
      .bind(session)
      .first();
    expect(sessionRow, "セッションの行は、残した記録から作る").toEqual({ first_at: T + 2 });
  });

  it("プロンプトの本文・道具の入力・API の本文は残らない（属性の名前だけ残る）", async () => {
    const session = newSession();
    await postLogs(
      logs([
        {
          ...record("user_prompt", session, 1, [str("prompt", SECRET), int("prompt_length", 30)]),
          body: { stringValue: SECRET },
        },
        record("tool_result", session, 2, [
          str("tool_name", "Bash"),
          str("tool_parameters", JSON.stringify({ command: SECRET })),
          str("tool_input", SECRET),
          str("error", SECRET),
        ]),
        record("api_request", session, 3, [
          str("body", SECRET),
          str("user.email", "x@example.com"),
        ]),
      ]),
    );
    const rows = await eventsOf(session);
    expect(rows).toHaveLength(3);
    const text = JSON.stringify(rows);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("x@example.com");
    expect(JSON.parse(rows[1].attribute_keys as string)).toContain("tool_parameters");
  });

  it("試しで届いた形（接頭辞の無い名前・文字列の数と Issue）を読み、人と組織を指す属性は名前も残さない", async () => {
    freezeNow();
    const session = newSession();
    const factory = [str("factory.issue", "1320"), str("factory.round", "1")];
    const person = [
      str("user.id", "uid-PERSON"),
      str("user.email", "x@example.com"),
      str("user.account_uuid", "acct-PERSON"),
      str("user.account_id", "acctid-PERSON"),
      str("organization.id", "org-PERSON"),
    ];
    const response = await postLogs(
      logs(
        [
          {
            attributes: [
              str("event.name", "tool_result"),
              str("session.id", session),
              str("ccr.session.id", `ccr-${session}`),
              str("prompt.id", "prompt-1"),
              str("tool_name", "Bash"),
              str("tool_use_id", "toolu-1"),
              str("request_id", "req-1"),
              str("event.timestamp", new Date(T).toISOString()),
              { key: "event.sequence", value: { intValue: 7 } },
              str("success", "false"),
              str("duration_ms", "321"),
              str("tool_input_size_bytes", "40"),
              str("tool_result_size_bytes", "80"),
              str("error_type", "ShellError"),
              str("anthropic.provider", "firstParty"),
              ...factory,
              ...person,
            ],
          },
          {
            attributes: [
              str("event.name", "user_prompt"),
              str("session.id", session),
              { key: "event.sequence", value: { intValue: 8 } },
              str("prompt", SECRET),
              ...factory,
              ...person,
            ],
          },
        ],
        [...factory, ...person],
      ),
      {},
      capturingEnv,
    );
    expect(response.status).toBe(200);
    const rows = await eventsOf(session);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: `${session}:7:claude_code.tool_result`,
      name: "claude_code.tool_result",
      at: T,
      issue: 1320,
      run: 1,
      sequence: 7,
      success: 0,
      duration_ms: 321,
      error_type: "ShellError",
    });
    expect(rows[1]).toMatchObject({ name: "claude_code.user_prompt", issue: 1320, run: 1 });
    const text = JSON.stringify(rows);
    for (const word of ["PERSON", "x@example.com", "user.", "organization.", SECRET]) {
      expect(text, `${word} が残らない`).not.toContain(word);
    }
    expect(
      handedLike("otlp:1320:1:"),
      "接頭辞の無い tool_result でもオーケストレーターへ渡す",
    ).toHaveLength(1);
  });

  it("文字列の anthropic.custom_base_url は、行のどこにも残らない", async () => {
    const session = newSession();
    const url = "https://someone:token-GATEWAY@gateway.example/v1";
    await postLogs(
      logs(
        [
          record("api_request", session, 1, [str("anthropic.custom_base_url", url)]),
          record("api_request", session, 2, [
            { key: "anthropic.custom_base_url", value: { boolValue: true } },
          ]),
        ],
        [str("anthropic.custom_base_url", url)],
      ),
    );
    const rows = await eventsOf(session);
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain("token-GATEWAY");
    expect(JSON.stringify(rows)).not.toContain("gateway.example");
    expect(JSON.parse(rows[1].attributes as string)).toMatchObject({
      "anthropic.custom_base_url": true,
    });
  });

  it("時刻もセッションも無い記録・点は、受けた時刻が違っても 2 回めで増えない", async () => {
    const marker = newSession();
    const payload = logs([{ attributes: [str("event.name", "timeless"), str("note", marker)] }]);
    const spy = vi.spyOn(Date, "now");
    spy.mockReturnValue(T + 1_000);
    expect((await postLogs(payload)).status).toBe(200);
    spy.mockReturnValue(T + 90_000);
    expect((await postLogs(payload)).status).toBe(200);
    // note の値は残さないので、受けた時刻で探す
    const n = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM otel_events WHERE name = 'claude_code.timeless' AND received_at IN (?, ?)",
    )
      .bind(T + 1_000, T + 90_000)
      .first<{ n: number }>();
    expect(n?.n).toBe(1);

    const metric = {
      resourceMetrics: [
        {
          scopeMetrics: [
            { metrics: [{ name: `timeless.${marker}`, gauge: { dataPoints: [{ asDouble: 1 }] } }] },
          ],
        },
      ],
    };
    spy.mockReturnValue(T + 1_000);
    await postMetrics(metric);
    spy.mockReturnValue(T + 90_000);
    await postMetrics(metric);
    const m = await env.DB.prepare("SELECT COUNT(*) AS n FROM otel_metrics WHERE name = ?")
      .bind(`timeless.${marker}`)
      .first<{ n: number }>();
    expect(m?.n).toBe(1);
  });

  it("同じ記録を 2 回受けても行が増えない", async () => {
    const session = newSession();
    const payload = logs([
      record("tool_result", session, 1, [str("tool_name", "Bash")]),
      // セッションと順の無い記録は、中身の SHA-256 で 1 行にまとめる
      {
        timeUnixNano: `${T}000000`,
        attributes: [str("event.name", "no_session"), str("note", session)],
      },
    ]);
    expect((await postLogs(payload)).status).toBe(200);
    expect((await postLogs(payload)).status).toBe(200);
    expect(await eventsOf(session)).toHaveLength(1);
    const hashed = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM otel_events WHERE name = 'claude_code.no_session' AND attribute_keys LIKE '%note%' AND at = ?",
    )
      .bind(T)
      .first<{ n: number }>();
    expect(hashed?.n).toBe(1);
  });

  it("知らない名前のイベント・名前の無いイベントでも落とさずに残す", async () => {
    const session = newSession();
    const response = await postLogs(
      logs([
        record("something_new", session, 1, [str("new.attribute", "v")]),
        { attributes: [str("session.id", session), int("event.sequence", 2)] },
      ]),
    );
    expect(response.status).toBe(200);
    const rows = await eventsOf(session);
    expect(
      rows.map((r) => r.name),
      "接頭辞の無い名前には付ける",
    ).toEqual(["claude_code.something_new", "(unknown)"]);
    expect(JSON.parse(rows[0].attribute_keys as string)).toContain("new.attribute");
  });

  /**
   * オーケストレーター（試験の台のオーケストレーター）に、回 1 を取った実装中の Issue を置き、時計を分の頭から 10 秒の所に止める
   * （1 分に 1 回の間引きを、分の境に左右されずに確かめる）
   */
  async function workingIssue(issue: number) {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await Factory.create("live");
    await start(f, issue);
    const now = Math.floor(f.now / 60_000) * 60_000 + 70_000;
    await f.advanceTo(now);
    const e: OtlpEnv = { ...f.workerEnv(), OTLP_KEY };
    return { f, now, env: e };
  }
  /** 回の生存の時刻（オーケストレーターは、AI の番の期限をここから数える） */
  const aliveAt = (f: Factory, issue: number) =>
    runInDurableObject(
      f.stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ alive_at: number | null }>(
            "SELECT alive_at FROM plan_runs WHERE issue = ? AND run = 1",
            issue,
          )
          .one().alive_at,
    );

  it("tool_result がオーケストレーターの期限を延ばす（回の生存の時刻を書く）。同じ分の 2 回めは同じ配送の ID で渡す（オーケストレーターが重複として捨てる）", async () => {
    const issue = 1301;
    const { f, now, env: e } = await workingIssue(issue);
    expect(await aliveAt(f, issue), "まだ今の時刻ではない").not.toBe(now);
    const resource = [int("factory.issue", issue), int("factory.round", 1)];
    const session = newSession();
    const first = await postLogs(
      logs([record("tool_result", session, 1, [str("tool_name", "Bash")])], resource),
      {},
      e,
    );
    expect(first.status).toBe(200);
    expect((await eventsOf(session))[0]).toMatchObject({ issue, run: 1 });
    expect(await aliveAt(f, issue), "生存の時刻が受けた時刻になった").toBe(now);

    await postLogs(
      logs([record("tool_result", session, 2, [str("tool_name", "Edit")])], resource),
      {},
      e,
    );
    const ids = new Set(
      f.received
        .filter((d) => d.deliveryId.startsWith(`otlp:${issue}:1:`))
        .map((d) => d.deliveryId),
    );
    expect([...ids], "同じ分は同じ配送の ID").toEqual([
      `otlp:${issue}:1:${Math.floor(now / 60_000)}`,
    ]);
    expect(await eventsOf(session)).toHaveLength(2);
  });

  it("api_request（API の呼び出し）も、オーケストレーターの期限を延ばす（#48）", async () => {
    const issue = 1351;
    const { f, now, env: e } = await workingIssue(issue);
    const session = newSession();
    const response = await postLogs(
      logs(
        [record("api_request", session, 1, [])],
        [int("factory.issue", issue), int("factory.round", 1)],
      ),
      {},
      e,
    );
    expect(response.status).toBe(200);
    expect(await aliveAt(f, issue), "生存の時刻が受けた時刻になった").toBe(now);
  });

  it("Issue と回の無い tool_result・生存にしないイベントは、オーケストレーターへ渡さない", async () => {
    const issue = 1302;
    const session = newSession();
    await postLogs(
      logs([record("tool_result", session, 1, [])], [int("factory.issue", issue)]),
      {},
      capturingEnv,
    );
    await postLogs(
      logs(
        [
          record("user_prompt", session, 2, []),
          record("tool_decision", session, 3, []),
          record("hook_execution_start", session, 4, []),
        ],
        [int("factory.issue", issue), int("factory.round", 1)],
      ),
      {},
      capturingEnv,
    );
    expect(handedLike(`otlp:${issue}:`)).toHaveLength(0);
  });

  it("オーケストレーターへ渡せなければ受け箱に入れて 503。記録は残り、送り直しと毎時の渡し直しで渡す", async () => {
    const issue = 1303;
    freezeNow();
    const brokenEnv: OtlpEnv = {
      ...otlpEnv,
      DIRECTOR: {
        getByName: () => ({
          receive: () => Promise.reject(new Error("オーケストレーターに届かない")),
        }),
      } as unknown as Env["DIRECTOR"],
    };
    const session = newSession();
    const payload = logs(
      [record("tool_result", session, 1, [])],
      [int("factory.issue", issue), int("factory.round", 0)],
    );
    expect((await postLogs(payload, {}, brokenEnv)).status).toBe(503);
    expect(await eventsOf(session)).toHaveLength(1);
    const pending = await env.DB.prepare(
      "SELECT delivery_id, forwarded_at FROM director_inbox WHERE delivery_id LIKE ?",
    )
      .bind(`otlp:${issue}:0:%`)
      .first<{ delivery_id: string; forwarded_at: number | null }>();
    expect(pending?.forwarded_at, "まだ渡せていない").toBeNull();

    expect((await postLogs(payload)).status, "送り直しでオーケストレーターへ渡せた").toBe(200);
    expect(await eventsOf(session), "記録は増えない").toHaveLength(1);
    // 受け箱の行は、毎時の渡し直しが渡し（オーケストレーターは重複として捨てる）、渡せた印を付ける
    await forwardPending(otlpEnv);
    const after = await env.DB.prepare(
      "SELECT forwarded_at FROM director_inbox WHERE delivery_id = ?",
    )
      .bind(pending!.delivery_id)
      .first<{ forwarded_at: number | null }>();
    expect(after?.forwarded_at, "毎時の渡し直しで印を付けた").not.toBeNull();
  });
});

describe("POST /otlp/v1/logs のフックの登録の残し方", () => {
  it("フックの登録（hook_registered）は、出来事と出所を残し、matcher とプラグインの名前は残さない", async () => {
    const session = newSession();
    await postLogs(
      logs([
        record("hook_registered", session, 1, [
          str("hook_event", "PreToolUse"),
          str("hook_source", "pluginHook"),
          str("hook_matcher", SECRET),
          str("plugin.name", "plugin-name-ZQX81"),
        ]),
      ]),
    );
    const rows = await eventsOf(session);
    expect(rows.map((r) => r.name)).toEqual(["claude_code.hook_registered"]);
    expect(JSON.parse(rows[0].attributes as string)).toMatchObject({
      hook_event: "PreToolUse",
      hook_source: "pluginHook",
    });
    const text = JSON.stringify(rows);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("plugin-name-ZQX81");
  });
});

describe("POST /otlp/v1/logs の生存の印の重なり", () => {
  it("同じ回の生存の印が、Issue と回の属性からも、2 つのセッションの ID からも見つかっても、1 回だけ渡す", async () => {
    const issue = 1304;
    const knowingEnv = capturingEnvWith({ issue, run: 1 });
    const attributed = logs(
      [record("tool_result", newSession(), 1, [])],
      [int("factory.issue", issue), int("factory.round", 1)],
    );
    const bySession = logs([
      record("tool_result", newSession(), 2, []),
      record("tool_result", newSession(), 3, []),
    ]);
    const send = (...parts: ReturnType<typeof logs>[]) =>
      postLogs({ resourceLogs: parts.flatMap((p) => p.resourceLogs) }, {}, knowingEnv);

    expect((await send(bySession)).status).toBe(200);
    expect(handedLike(`otlp:${issue}:1:`), "セッションの ID どうしの重なり").toHaveLength(1);
    expect((await send(attributed, bySession)).status).toBe(200);
    expect(handedLike(`otlp:${issue}:1:`), "属性とセッションの ID の重なり").toHaveLength(2);
  });
});

describe("POST /otlp/v1/metrics の残し方", () => {
  it("名前・属性・値・時刻を残し、同じ点を 2 回受けても増えない", async () => {
    const session = newSession();
    const payload = {
      resourceMetrics: [
        {
          resource: { attributes: [int("factory.issue", 1310), int("factory.round", 2)] },
          scopeMetrics: [
            {
              scope: { name: "com.anthropic.claude_code" },
              metrics: [
                {
                  name: "claude_code.cost.usage",
                  unit: "USD",
                  sum: {
                    aggregationTemporality: 1,
                    isMonotonic: true,
                    dataPoints: [
                      {
                        asDouble: 0.5,
                        startTimeUnixNano: `${T}000000`,
                        timeUnixNano: `${T + 60_000}000000`,
                        attributes: [
                          str("session.id", session),
                          str("model", "model-x"),
                          str("user.email", "x@example.com"),
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    expect((await postMetrics(payload)).status).toBe(200);
    const second = await postMetrics(payload);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({});
    const rows = (
      await env.DB.prepare("SELECT * FROM otel_metrics WHERE session_id = ?")
        .bind(session)
        .all<Record<string, unknown>>()
    ).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "claude_code.cost.usage",
      unit: "USD",
      kind: "sum",
      temporality: 1,
      value: 0.5,
      start_at: T,
      at: T + 60_000,
      issue: 1310,
      run: 2,
    });
    expect(JSON.parse(rows[0].attributes as string)).toEqual({
      model: "model-x",
      "session.id": session,
    });
    expect(JSON.stringify(rows[0])).not.toContain("x@example.com");
    const keys = JSON.parse(rows[0].attribute_keys as string) as string[];
    expect(keys, "属性の名前の列にも人を指す名前が無い").not.toContain("user.email");
    expect(keys.some((k) => k.startsWith("user."))).toBe(false);
    expect(keys).toContain("model");
  });
});
