import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DIRECTOR_NAME } from "../../src/director.ts";
import { MAX_RECORDS } from "../../src/core/otlp.ts";
import { AI_DEADLINE_MS } from "../../src/core/rules.ts";
import { handleOtlpLogs, handleOtlpMetrics, MAX_OTLP_BODY, type OtlpEnv } from "../../src/otlp.ts";
import { toStored } from "../../src/core/phase.ts";

const URL_BASE = "https://worker.example";
/** テストだけの鍵（本物ではない） */
const OTLP_KEY = "test-otlp-key";
const otlpEnv: OtlpEnv = { ...env, OTLP_KEY };
const SECRET = "プロンプトに書いた秘密の文-ZQX81";
const T = Date.UTC(2026, 11, 15, 1, 0, 0);

const director = () => env.DIRECTOR.getByName(DIRECTOR_NAME);
const stateOf = async (issue: number) => {
  const state = (await director().snapshot()).find((s) => s.issue === issue);
  return state && toStored(state);
};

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
      request("/otlp/v1/logs", "\x0a\x00", { type: "application/x-protobuf" }),
      otlpEnv,
    );
    expect(proto.status).toBe(415);
    const metrics = await handleOtlpMetrics(
      request("/otlp/v1/metrics", "\x0a\x00", { type: "application/x-protobuf" }),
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
  afterEach(() => vi.restoreAllMocks());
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
    const inbox = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM director_inbox WHERE delivery_id LIKE 'otlp:1320:1:%'",
    ).first<{ n: number }>();
    expect(inbox?.n, "接頭辞の無い tool_result でも指揮へ渡す").toBe(1);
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

  it("tool_result が指揮の期限を延ばす。同じ分の 2 回めは受け箱に入れない", async () => {
    const issue = 1301;
    const now = freezeNow();
    // 今の期限は、知らせで延びた後の期限（受けた時刻 + AI_DEADLINE_MS）より前に置く
    const before = now + AI_DEADLINE_MS / 2;
    // 指揮 main はほかのテストと共有なので、回を取った AI の番を直に置く（ingest.test.ts と同じ）
    await runInDurableObject(director(), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO issues (issue, turn, deadline, expired, run, claimed, waiting_since)
         VALUES (?, 'ai', ?, 0, 1, 1, NULL)`,
        issue,
        before,
      );
    });
    const resource = [int("factory.issue", issue), int("factory.round", 1)];
    const session = newSession();
    const first = await postLogs(
      logs([record("tool_result", session, 1, [str("tool_name", "Bash")])], resource),
    );
    expect(first.status).toBe(200);
    expect((await eventsOf(session))[0]).toMatchObject({ issue, run: 1 });
    expect((await stateOf(issue))!.deadline!, "期限が延びた").toBe(now + AI_DEADLINE_MS);

    await postLogs(logs([record("tool_result", session, 2, [str("tool_name", "Edit")])], resource));
    const inbox = await env.DB.prepare(
      "SELECT delivery_id, forwarded_at FROM director_inbox WHERE delivery_id LIKE ?",
    )
      .bind(`otlp:${issue}:1:%`)
      .all<{ delivery_id: string; forwarded_at: number | null }>();
    expect(inbox.results, "同じ分は 1 行").toHaveLength(1);
    expect(inbox.results[0].delivery_id).toBe(`otlp:${issue}:1:${Math.floor(now / 60_000)}`);
    expect(inbox.results[0].forwarded_at, "渡せた印").not.toBeNull();
    expect(await eventsOf(session)).toHaveLength(2);
  });

  it("api_request（API の呼び出し）も、指揮の期限を延ばす（#48）", async () => {
    const issue = 1351;
    const now = freezeNow();
    const before = now + AI_DEADLINE_MS / 2;
    await runInDurableObject(director(), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO issues (issue, turn, deadline, expired, run, claimed, waiting_since)
         VALUES (?, 'ai', ?, 0, 1, 1, NULL)`,
        issue,
        before,
      );
    });
    const session = newSession();
    const response = await postLogs(
      logs(
        [record("api_request", session, 1, [])],
        [int("factory.issue", issue), int("factory.round", 1)],
      ),
    );
    expect(response.status).toBe(200);
    expect((await stateOf(issue))!.deadline!, "期限が延びた").toBe(now + AI_DEADLINE_MS);
  });

  it("Issue と回の無い tool_result・生存にしないイベントは、指揮へ渡さない", async () => {
    const issue = 1302;
    const session = newSession();
    await postLogs(logs([record("tool_result", session, 1, [])], [int("factory.issue", issue)]));
    await postLogs(
      logs(
        [
          record("user_prompt", session, 2, []),
          record("tool_decision", session, 3, []),
          record("hook_execution_start", session, 4, []),
        ],
        [int("factory.issue", issue), int("factory.round", 1)],
      ),
    );
    const n = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM director_inbox WHERE delivery_id LIKE ?",
    )
      .bind(`otlp:${issue}:%`)
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("指揮へ渡せなければ 503。記録と受け箱の行は残り、送り直しで渡し直す", async () => {
    const issue = 1303;
    freezeNow();
    const brokenEnv: OtlpEnv = {
      ...otlpEnv,
      DIRECTOR: {
        getByName: () => ({
          receive: () => Promise.reject(new Error("指揮に届かない")),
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

    expect((await postLogs(payload)).status).toBe(200);
    expect(await eventsOf(session), "記録は増えない").toHaveLength(1);
    const after = await env.DB.prepare(
      "SELECT forwarded_at FROM director_inbox WHERE delivery_id = ?",
    )
      .bind(pending!.delivery_id)
      .first<{ forwarded_at: number | null }>();
    expect(after?.forwarded_at, "送り直しで渡せた").not.toBeNull();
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
