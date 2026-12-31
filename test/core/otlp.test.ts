import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { byCodeUnit } from "../../src/flow/core/order.ts";
import {
  fingerprint,
  HEARTBEAT_EVENTS,
  heartbeatsFrom,
  MAX_TEXT,
  sessionsToResolve,
  nanosToMillis,
  parseLogs,
  parseMetrics,
  parseTraces,
  SPAN_ATTRIBUTES,
  TOO_MANY,
  UNKNOWN_EVENT,
} from "../../src/telemetry/core/otlp.ts";

function eventsOf(input: unknown, receivedAt: number) {
  const events = parseLogs(input, receivedAt);
  assert.ok(Array.isArray(events), "記録の一覧になる");
  return events;
}
function pointsOf(input: unknown, receivedAt: number) {
  const points = parseMetrics(input, receivedAt);
  assert.ok(Array.isArray(points), "点の一覧になる");
  return points;
}

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const NANOS = `${T}000000`;
const PROMPT = "プロンプトに書いた秘密の文-ZQX81";

const str = (key: string, v: string) => ({ key, value: { stringValue: v } });
const int = (key: string, v: number) => ({ key, value: { intValue: String(v) } });
const dbl = (key: string, v: number) => ({ key, value: { doubleValue: v } });

/** opentelemetry-proto の examples/logs.json の形に、Claude Code の名前と属性を入れたもの */
function logs(
  records: unknown[],
  resource: unknown[] = [int("factory.issue", 7), int("factory.round", 2)],
) {
  return {
    resourceLogs: [
      {
        resource: { attributes: [str("service.name", "claude-code"), ...resource] },
        scopeLogs: [{ scope: { name: "com.anthropic.claude_code.events" }, logRecords: records }],
      },
    ],
  };
}

const record = (name: string, attributes: unknown[], o: Record<string, unknown> = {}) => ({
  timeUnixNano: NANOS,
  observedTimeUnixNano: NANOS,
  body: { stringValue: `claude_code.${name}` },
  attributes: [
    str("event.name", name),
    str("session.id", "session-1"),
    str("prompt.id", "prompt-1"),
    int("event.sequence", 3),
    ...attributes,
  ],
  ...o,
});

it("どのサブエージェントの分かを残す", () => {
  const agent = {
    agent_id: "a-1",
    parent_agent_id: "a-0",
    "agent.name": "custom",
    agent_type: "Explore",
  };
  const attributes = Object.entries(agent).map(([key, value]) => str(key, value));
  const [event] = eventsOf(logs([record("subagent_completed", attributes)]), T);
  assert.partialDeepStrictEqual(event?.attributes, agent);
});

describe("parseLogs（OTLP の logs を残す形に直す）", () => {
  it("tool_result の名前・時刻・セッション・Issue と回・道具・成功・所要時間を読む", () => {
    const [e] = eventsOf(
      logs([
        record("tool_result", [
          str("tool_name", "Bash"),
          str("success", "true"),
          int("duration_ms", 1234),
          str("tool_parameters", PROMPT),
          str("decision_type", "accept"),
          str("decision_source", "config"),
        ]),
      ]),
      0,
    );
    assert.equal(e.name, "claude_code.tool_result");
    assert.equal(e.at, T);
    assert.equal(e.sessionId, "session-1");
    assert.equal(e.promptId, "prompt-1");
    assert.equal(e.sequence, 3);
    assert.equal(e.key, "session-1:3:claude_code.tool_result");
    assert.deepEqual([e.issue, e.round], [7, 2]);
    assert.deepEqual([e.toolName, e.success, e.durationMs], ["Bash", true, 1234]);
    assert.deepEqual([e.decision, e.decisionSource], ["accept", "config"]);
    assert.ok(e.attributeKeys.includes("tool_parameters"), "名前は残る");
    assert.ok(!JSON.stringify(e).includes(PROMPT), "値は残らない");
  });

  it("api_request の費用とトークン、tool_decision の判定と出どころを読む", () => {
    const [api, decision] = eventsOf(
      logs([
        record("api_request", [
          str("model", "model-x"),
          dbl("cost_usd", 0.0123),
          int("input_tokens", 100),
          int("output_tokens", 20),
          int("cache_read_tokens", 5),
          int("cache_creation_tokens", 1),
        ]),
        record("tool_decision", [
          str("tool_name", "Edit"),
          str("decision", "reject"),
          str("source", "user_reject"),
          str("permission_mode", "default"),
        ]),
      ]),
      0,
    );
    assert.deepEqual(
      [
        api.model,
        api.costUsd,
        api.inputTokens,
        api.outputTokens,
        api.cacheReadTokens,
        api.cacheCreationTokens,
      ],
      ["model-x", 0.0123, 100, 20, 5, 1],
    );
    assert.deepEqual(
      [decision.toolName, decision.decision, decision.decisionSource, decision.permissionMode],
      ["Edit", "reject", "user_reject", "default"],
    );
  });

  it("プロンプトの本文・本文（body）・メールアドレスは残さない", () => {
    const [e] = eventsOf(
      logs([
        record(
          "user_prompt",
          [str("prompt", PROMPT), str("user.email", "x@example.com"), int("prompt_length", 9)],
          {
            body: { stringValue: PROMPT },
          },
        ),
      ]),
      0,
    );
    assert.equal(e.name, "claude_code.user_prompt");
    assert.deepEqual(e.attributes["prompt_length"], 9);
    const text = JSON.stringify(e);
    assert.ok(!text.includes(PROMPT));
    assert.ok(!text.includes("x@example.com"));
  });

  it("名前は eventName → event.name → claude_code.* の本文の順に読み、接頭辞の無い名前には付ける", () => {
    const events = eventsOf(
      logs([
        { eventName: "claude_code.api_error", attributes: [str("event.name", "x")] },
        { attributes: [str("event.name", "api_refusal")] },
        { attributes: [str("event.name", "brand_new_event")] },
        { attributes: [str("event.name", "other.vendor.event")] },
        { body: { stringValue: "claude_code.something_new" } },
        { body: { stringValue: PROMPT } },
      ]),
      T,
    );
    assert.deepEqual(
      events.map((e) => e.name),
      [
        "claude_code.api_error",
        "claude_code.api_refusal",
        "claude_code.brand_new_event",
        "other.vendor.event",
        "claude_code.something_new",
        UNKNOWN_EVENT,
      ],
    );
    assert.equal(events[5].at, T, "時刻が無ければ受けた時刻");
    assert.equal(events[5].key, null, "セッションと順が無ければ鍵は無い");
  });

  it("知らない属性の形（配列・kvlist）や長い文字列でも落とさない", () => {
    const [e] = eventsOf(
      logs([
        record("tool_result", [
          { key: "tool_name", value: { stringValue: "x".repeat(500) } },
          { key: "weird", value: { arrayValue: { values: [{ stringValue: PROMPT }] } } },
          { key: "success", value: { kvlistValue: { values: [] } } },
          { nokey: true },
        ]),
      ]),
      0,
    );
    assert.equal(e.toolName?.length, MAX_TEXT);
    assert.equal(e.success, null);
    assert.ok(e.attributeKeys.includes("weird"));
    assert.ok(!JSON.stringify(e).includes(PROMPT));
  });

  it("Issue と回が無ければ null。セッションの ID は resource からも読む", () => {
    const [e] = eventsOf(
      logs(
        [{ attributes: [str("event.name", "tool_result"), int("event.sequence", 1)] }],
        [str("ccr.session.id", "ccr-1"), str("factory.issue", "0")],
      ),
      0,
    );
    assert.deepEqual([e.issue, e.round, e.ccrSessionId], [null, null, "ccr-1"]);
    assert.equal(e.key, "ccr-1:1:claude_code.tool_result");
  });

  it("試しで届いた形: 数は文字列、factory.* は記録の属性にも文字列で届き、人と組織を指す属性は名前も残さない", () => {
    const [e] = eventsOf(
      logs(
        [
          {
            attributes: [
              str("event.name", "tool_result"),
              str("session.id", "s1"),
              str("ccr.session.id", "c1"),
              { key: "event.sequence", value: { intValue: 4 } },
              str("success", "false"),
              str("duration_ms", "250"),
              str("tool_input_size_bytes", "12"),
              str("error_type", "ShellError"),
              str("factory.issue", "10"),
              str("factory.round", "1"),
              str("user.id", "uid-secret"),
              str("user.email", "x@example.com"),
              str("user.account_uuid", "acct-secret"),
              str("user.account_id", "acct-id-secret"),
              str("organization.id", "org-secret"),
              { key: "anthropic.custom_base_url", value: { boolValue: false } },
            ],
          },
        ],
        [str("factory.issue", "10"), str("factory.round", "1"), str("user.id", "uid-secret")],
      ),
      0,
    );
    assert.equal(e.name, "claude_code.tool_result");
    assert.deepEqual(
      [e.issue, e.round, e.sequence, e.key],
      [10, 1, 4, "s1:4:claude_code.tool_result"],
    );
    assert.deepEqual([e.success, e.durationMs, e.errorType], [false, 250, "ShellError"]);
    assert.equal(e.attributes["tool_input_size_bytes"], "12");
    assert.equal(e.attributes["anthropic.custom_base_url"], false);
    const text = JSON.stringify(e);
    for (const word of ["secret", "x@example.com", "user.", "organization."]) {
      assert.ok(!text.includes(word), `${word} が残らない`);
    }
  });

  it("Issue と回は、記録の属性に無ければ resource から読む", () => {
    const [e] = eventsOf(
      logs(
        [{ attributes: [str("event.name", "tool_result"), str("factory.round", "3")] }],
        [str("factory.issue", "10"), str("factory.round", "1")],
      ),
      0,
    );
    assert.deepEqual([e.issue, e.round], [10, 3]);
  });

  it("空の要求は空の一覧。形の合わないものは null", () => {
    assert.deepEqual(parseLogs({}, 0), []);
    assert.deepEqual(parseLogs({ resourceLogs: [] }, 0), []);
    assert.equal(parseLogs([], 0), null);
    assert.equal(parseLogs({ resourceLogs: {} }, 0), null);
    assert.equal(parseLogs({ resourceLogs: [1] }, 0), null);
    assert.equal(parseLogs({ resourceLogs: [{ scopeLogs: [{ logRecords: ["x"] }] }] }, 0), null);
  });
});

describe("記録の時刻", () => {
  it("時刻は timeUnixNano → observedTimeUnixNano → event.timestamp の順に読み、どれも読めなければ受けた時刻", () => {
    const OBSERVED = T + 1000;
    const STAMP = T + 2000;
    const observedTimeUnixNano = `${OBSERVED}000000`;
    const stamp = [str("event.timestamp", new Date(STAMP).toISOString())];
    const none = { timeUnixNano: undefined, observedTimeUnixNano: undefined };
    const times = eventsOf(
      logs([
        record("a", stamp, { observedTimeUnixNano }),
        record("b", stamp, { timeUnixNano: undefined, observedTimeUnixNano }),
        record("c", stamp, { timeUnixNano: "0", observedTimeUnixNano }),
        record("d", stamp, none),
        record("e", [str("event.timestamp", "時刻ではない")], none),
        record("f", [], none),
      ]),
      99,
    ).map((e) => [e.at, e.timeKnown]);
    assert.deepEqual(times, [
      [T, true],
      [OBSERVED, true],
      [OBSERVED, true],
      [STAMP, true],
      [99, false],
      [99, false],
    ]);
  });
});

describe("記録の数の上限", () => {
  it("上限を超えたら TOO_MANY、上限ちょうどは受ける", () => {
    const records = (n: number) => logs(Array.from({ length: n }, () => ({})));
    assert.equal(parseLogs(records(3), 0, 2), TOO_MANY);
    assert.equal((parseLogs(records(2), 0, 2) as unknown[]).length, 2);
    const metrics = (n: number) => ({
      resourceMetrics: [
        {
          scopeMetrics: [
            {
              metrics: [
                { name: "g", gauge: { dataPoints: Array.from({ length: n }, () => ({})) } },
              ],
            },
          ],
        },
      ],
    });
    assert.equal(parseMetrics(metrics(3), 0, 2), TOO_MANY);
    assert.equal((parseMetrics(metrics(2), 0, 2) as unknown[]).length, 2);
  });
});

describe("anthropic.custom_base_url", () => {
  it("真偽値のときだけ残し、文字列（URL）は捨てる", () => {
    const url = "https://someone:token-XYZ@gateway.example";
    const [asBool, asText] = eventsOf(
      logs([
        { attributes: [{ key: "anthropic.custom_base_url", value: { boolValue: true } }] },
        { attributes: [str("anthropic.custom_base_url", url)] },
      ]),
      0,
    );
    assert.equal(asBool.attributes["anthropic.custom_base_url"], true);
    assert.equal(asText.attributes["anthropic.custom_base_url"], undefined);
    assert.ok(!JSON.stringify(asText).includes("token-XYZ"));
  });
});

describe("nanosToMillis", () => {
  it("ナノ秒の文字列をミリ秒に直し、0 と読めないものは null", () => {
    assert.equal(nanosToMillis("1544712660300000000"), 1544712660300);
    assert.equal(nanosToMillis("0"), null);
    assert.equal(nanosToMillis("abc"), null);
    assert.equal(nanosToMillis(undefined), null);
  });
});

describe("parseMetrics（OTLP の metrics を残す形に直す）", () => {
  it("sum・gauge は値、histogram は合計と件数。知らない種類も値の無い 1 行で残す", () => {
    const points = pointsOf(
      {
        resourceMetrics: [
          {
            resource: { attributes: [int("factory.issue", 7), int("factory.round", 1)] },
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: "claude_code.token.usage",
                    unit: "tokens",
                    sum: {
                      aggregationTemporality: 1,
                      isMonotonic: true,
                      dataPoints: [
                        {
                          asInt: "120",
                          startTimeUnixNano: NANOS,
                          timeUnixNano: NANOS,
                          attributes: [
                            str("session.id", "s1"),
                            str("type", "input"),
                            str("user.email", "x@example.com"),
                          ],
                        },
                      ],
                    },
                  },
                  { name: "g", gauge: { dataPoints: [{ asDouble: 1.5, timeUnixNano: NANOS }] } },
                  {
                    name: "h",
                    histogram: { dataPoints: [{ count: "2", sum: 3, timeUnixNano: NANOS }] },
                  },
                  { name: "new.kind", somethingElse: {} },
                ],
              },
            ],
          },
        ],
      },
      T + 1,
    );
    assert.equal(points.length, 4);
    assert.deepEqual(
      points.map((p) => [p.name, p.kind, p.value, p.count]),
      [
        ["claude_code.token.usage", "sum", 120, null],
        ["g", "gauge", 1.5, null],
        ["h", "histogram", 3, 2],
        ["new.kind", "unknown", null, null],
      ],
    );
    assert.deepEqual(points[0].attributes, { "session.id": "s1", type: "input" });
    assert.deepEqual(
      [points[0].sessionId, points[0].issue, points[0].round, points[0].temporality],
      ["s1", 7, 1, 1],
    );
    assert.ok(!points[0].attributeKeys.includes("user.email"), "人を指す属性は名前も残さない");
    assert.equal(points[3].at, T + 1);
  });

  it("形の合わないものは null", () => {
    assert.deepEqual(parseMetrics({}, 0), []);
    assert.equal(parseMetrics({ resourceMetrics: "x" }, 0), null);
    assert.equal(
      parseMetrics({ resourceMetrics: [{ scopeMetrics: [{ metrics: [1] }] }] }, 0),
      null,
    );
  });
});

describe("作業フォルダのリポジトリ（vcs.*）", () => {
  const vcs = (owner: string, name: string, provider = "github") => [
    str("vcs.owner.name", owner),
    str("vcs.repository.name", name),
    str("vcs.provider.name", provider),
  ];
  const originOf = (attributes: unknown[], resource?: unknown[]) =>
    eventsOf(logs([record("tool_result", attributes)], resource), T)[0].origin;

  it("記録の属性から owner/name を読む。無ければ resource の属性から読む", () => {
    assert.equal(originOf(vcs("owner", "repo.js")), "owner/repo.js");
    assert.equal(originOf([], vcs("owner", "repo")), "owner/repo");
    assert.equal(originOf([]), null);
  });

  it("GitHub でないもの・片方しか無いもの・名前の形でないものは読まない", () => {
    assert.equal(originOf(vcs("owner", "repo", "gitlab")), null);
    assert.equal(originOf(vcs("owner", "repo").slice(1)), null);
    assert.equal(originOf(vcs("group/sub", "repo")), null);
    assert.equal(originOf(vcs("owner", "")), null);
  });

  it("値は残す属性に入らない", () => {
    const [event] = eventsOf(logs([record("tool_result", vcs("owner", "private-name"))]), T);
    assert.ok(!JSON.stringify({ ...event, origin: null }).includes("private-name"));
  });
});

describe("fingerprint", () => {
  it("時刻の無い記録・点は、受けた時刻が違っても同じ", () => {
    const [a] = eventsOf(logs([{ body: { stringValue: "claude_code.x" } }]), T);
    const [b] = eventsOf(logs([{ body: { stringValue: "claude_code.x" } }]), T + 5000);
    assert.equal(a.timeKnown, false);
    assert.equal(fingerprint(a), fingerprint(b));
    const metric = {
      resourceMetrics: [
        { scopeMetrics: [{ metrics: [{ name: "g", gauge: { dataPoints: [{ asDouble: 1 }] } }] }] },
      ],
    };
    const [p] = pointsOf(metric, T);
    const [q] = pointsOf(metric, T + 5000);
    assert.equal(fingerprint(p), fingerprint(q));
  });

  it("時刻のある記録は、時刻が違えば違う", () => {
    const at = (nanos: string) => eventsOf(logs([{ timeUnixNano: nanos }]), 0)[0];
    assert.notEqual(fingerprint(at(`${T}000000`)), fingerprint(at(`${T + 1}000000`)));
  });

  it("同じ中身なら同じ、違えば違う", () => {
    const [a] = eventsOf(logs([{ body: { stringValue: "claude_code.x" } }]), T);
    const [b] = eventsOf(logs([{ body: { stringValue: "claude_code.x" } }]), T);
    const [c] = eventsOf(logs([{ body: { stringValue: "claude_code.y" } }]), T);
    assert.equal(fingerprint(a), fingerprint(b));
    assert.notEqual(fingerprint(a), fingerprint(c));
  });
});

describe("heartbeatsFrom（tool_result・api_request を生存に直す）", () => {
  const parse = (records: unknown[], resource?: unknown[]) => eventsOf(logs(records, resource), 0);

  it("生存にする記録は、道具の結果と API の呼び出しの 2 つ（#48）", () => {
    assert.deepEqual([...HEARTBEAT_EVENTS].sort(byCodeUnit), [
      "claude_code.api_request",
      "claude_code.tool_result",
    ]);
  });

  it("Issue と回のある tool_result・api_request を、受けた分ごとに 1 つの heartbeat にする", () => {
    const events = parse([
      record("tool_result", [str("tool_name", "Bash")]),
      record("tool_result", [str("tool_name", "Edit")]),
      record("api_request", []),
    ]);
    const received = T + 30_000;
    assert.deepEqual(heartbeatsFrom(events, received), [
      {
        deliveryId: `otlp:7:2:${Math.floor(received / 60_000)}`,
        turn: { issue: 7, event: { type: "heartbeat", run: 2, at: received } },
      },
    ]);
  });

  it("道具を使わない間も、api_request だけで heartbeat にする。分が変われば別の heartbeat", () => {
    const events = parse([record("api_request", [])]);
    const first = T + 10_000;
    const next = T + 70_000;
    assert.deepEqual(heartbeatsFrom(events, first), [
      {
        deliveryId: `otlp:7:2:${Math.floor(first / 60_000)}`,
        turn: { issue: 7, event: { type: "heartbeat", run: 2, at: first } },
      },
    ]);
    assert.notEqual(
      heartbeatsFrom(events, next)[0]?.deliveryId,
      heartbeatsFrom(events, first)[0]?.deliveryId,
    );
  });

  it("生存にしない記録（user_prompt・tool_decision・hook_execution_start など）では渡さない", () => {
    const events = parse([
      record("user_prompt", []),
      record("tool_decision", []),
      record("hook_execution_start", []),
      record("assistant_response", []),
    ]);
    assert.deepEqual(heartbeatsFrom(events, T), []);
  });

  it("Issue か回が無ければ渡さない", () => {
    assert.deepEqual(heartbeatsFrom(parse([record("tool_result", [])], []), T), []);
    assert.deepEqual(
      heartbeatsFrom(parse([record("tool_result", [])], [int("factory.issue", 7)]), T),
      [],
    );
  });

  it("Issue か回が無い tool_result は、セッションの ID（session.id、次に ccr.session.id）を、オーケストレーターに聞く並びにする", () => {
    const events = parse(
      [
        record("tool_result", []),
        record("tool_result", [], { timeUnixNano: `${T + 5}000000` }),
        record("api_request", []),
      ],
      [str("ccr.session.id", "ccr-1")],
    );
    assert.deepEqual(sessionsToResolve(events), [["session-1", "ccr-1"]], "同じ並びは 1 つ");
    assert.deepEqual(
      sessionsToResolve(parse([record("api_request", [])], [str("ccr.session.id", "ccr-1")])),
      [["session-1", "ccr-1"]],
      "api_request だけでも聞く（#48）",
    );
    assert.deepEqual(
      sessionsToResolve(parse([record("user_prompt", [])], [str("ccr.session.id", "ccr-1")])),
      [],
      "生存にしない記録では聞かない",
    );
    const withRun = parse(
      [record("tool_result", [])],
      [int("factory.issue", 7), int("factory.round", 2)],
    );
    assert.deepEqual(sessionsToResolve(withRun), [], "Issue と回があれば聞かない");
  });
});

const TRACE = "5b8efff798038103d269b633813fc60c";
const ROOT = "eee19b7ec3c1b174";
const CHILD = "eee19b7ec3c1b173";

/** opentelemetry-proto の examples/trace.json の形に、Claude Code の名前と属性を入れたもの */
function traces(
  spans: unknown[],
  resource: unknown[] = [int("factory.issue", 7), int("factory.round", 2)],
) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [str("service.name", "claude-code"), ...resource] },
        scopeSpans: [{ scope: { name: "com.anthropic.claude_code.tracing" }, spans }],
      },
    ],
  };
}

const span = (name: string, attributes: unknown[], o: Record<string, unknown> = {}) => ({
  traceId: TRACE,
  spanId: CHILD,
  parentSpanId: ROOT,
  name,
  kind: 1,
  startTimeUnixNano: NANOS,
  endTimeUnixNano: `${T + 1500}250000`,
  attributes: [str("session.id", "session-1"), ...attributes],
  status: {},
  ...o,
});

function spansOf(input: unknown, receivedAt: number) {
  const spans = parseTraces(input, receivedAt);
  assert.ok(Array.isArray(spans), "スパンの一覧になる");
  return spans;
}

describe("parseTraces", () => {
  it("ID・親・名前・時刻・かかった時間・状態・Issue と回・道具・モデル・トークン・成功を読む", () => {
    const [llm, tool] = spansOf(
      traces([
        span(
          "claude_code.llm_request",
          [
            str("model", "model-x"),
            int("input_tokens", 1000),
            str("output_tokens", "200"),
            int("cache_read_tokens", 50),
            int("cache_creation_tokens", 10),
            str("stop_reason", "end_turn"),
            dbl("ttft_ms", 321.5),
            str("success", "true"),
          ],
          { status: { code: 1 } },
        ),
        span(
          "claude_code.tool",
          [str("tool_name", "Bash"), { key: "success", value: { boolValue: false } }],
          { spanId: "AAAABBBBCCCCDDDD", status: { code: "STATUS_CODE_ERROR", message: PROMPT } },
        ),
      ]),
      T + 99_000,
    );
    assert.deepEqual(
      {
        key: llm.key,
        traceId: llm.traceId,
        spanId: llm.spanId,
        parentSpanId: llm.parentSpanId,
        name: llm.name,
        at: llm.at,
        timeKnown: llm.timeKnown,
        endAt: llm.endAt,
        durationMs: llm.durationMs,
        status: llm.status,
        sessionId: llm.sessionId,
        issue: llm.issue,
        round: llm.round,
        model: llm.model,
        inputTokens: llm.inputTokens,
        outputTokens: llm.outputTokens,
        cacheReadTokens: llm.cacheReadTokens,
        cacheCreationTokens: llm.cacheCreationTokens,
        success: llm.success,
      },
      {
        key: `${TRACE}:${CHILD}`,
        traceId: TRACE,
        spanId: CHILD,
        parentSpanId: ROOT,
        name: "claude_code.llm_request",
        at: T,
        timeKnown: true,
        endAt: T + 1500,
        durationMs: 1500.25,
        status: "ok",
        sessionId: "session-1",
        issue: 7,
        round: 2,
        model: "model-x",
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 50,
        cacheCreationTokens: 10,
        success: true,
      },
    );
    assert.equal(llm.attributes.stop_reason, "end_turn");
    assert.equal(llm.attributes.ttft_ms, 321.5);
    assert.equal(tool.spanId, "aaaabbbbccccdddd", "ID は小文字にそろえる");
    assert.equal(tool.status, "error");
    assert.equal(tool.toolName, "Bash");
    assert.equal(tool.success, false);
    assert.ok(!JSON.stringify(tool).includes(PROMPT), "状態のメッセージは残さない");
  });

  it("本文に当たる属性と events の中身は値を残さず、属性の名前と events の名前だけ残す", () => {
    const [s] = spansOf(
      traces([
        span(
          "claude_code.tool.execution",
          [
            str("tool_name", "Bash"),
            str("user_prompt", PROMPT),
            str("tool_input", PROMPT),
            str("full_command", PROMPT),
            str("file_path", `/home/${PROMPT}`),
            str("new.attribute", PROMPT),
            str("user.email", "x@example.com"),
            int("user_prompt_length", 30),
          ],
          {
            events: [
              {
                name: "tool.output",
                timeUnixNano: NANOS,
                attributes: [str("output", PROMPT), str("bash_output", PROMPT)],
              },
              { name: "tool.output", attributes: [] },
              { name: "", attributes: [str("x", PROMPT)] },
            ],
          },
        ),
      ]),
      T,
    );
    assert.ok(!JSON.stringify(s).includes(PROMPT));
    assert.ok(!JSON.stringify(s).includes("x@example.com"));
    for (const key of ["user_prompt", "tool_input", "full_command", "file_path", "new.attribute"]) {
      assert.ok(s.attributeKeys.includes(key), `${key} の名前は残る`);
      assert.ok(!(key in s.attributes), `${key} の値は残らない`);
      assert.ok(!SPAN_ATTRIBUTES.has(key), `${key} は許していない`);
    }
    assert.ok(!s.attributeKeys.includes("user.email"), "人を指す属性は名前も残さない");
    assert.equal(s.attributes.user_prompt_length, 30);
    assert.deepEqual(s.eventNames, ["tool.output"]);
  });

  it("ID の形が合わないスパンは鍵が無く、時刻が無ければ受けた時刻で、名前が無ければ (unknown)", () => {
    const [s] = spansOf(
      traces([
        {
          traceId: "00000000000000000000000000000000",
          spanId: "not-hex",
          parentSpanId: "",
          attributes: [int("duration_ms", 42)],
        },
      ]),
      T + 5,
    );
    assert.equal(s.key, null);
    assert.equal(s.traceId, null);
    assert.equal(s.spanId, null);
    assert.equal(s.parentSpanId, null);
    assert.equal(s.name, UNKNOWN_EVENT);
    assert.equal(s.at, T + 5);
    assert.equal(s.timeKnown, false);
    assert.equal(s.endAt, null);
    assert.equal(s.durationMs, 42, "時刻が無ければ属性の duration_ms");
    assert.equal(s.status, "unset");
    assert.equal(s.sessionId, null);
  });

  it("終わりが始まりより前なら、かかった時間は無し。Issue と回はスパンの属性を先に見る", () => {
    const [s] = spansOf(
      traces(
        [
          span("claude_code.interaction", [str("factory.issue", "9"), str("factory.round", "0")], {
            endTimeUnixNano: `${T - 1}000000`,
          }),
        ],
        [int("factory.issue", 7), int("factory.round", 2), str("ccr.session.id", "ccr-1")],
      ),
      T,
    );
    assert.equal(s.durationMs, null);
    assert.equal(s.issue, 9);
    assert.equal(s.round, 0);
    assert.equal(s.ccrSessionId, "ccr-1", "resource のセッションの ID も読む");
  });

  it("形が合わなければ null。空の要求は空の一覧。数が上限を超えたら TOO_MANY", () => {
    for (const bad of [
      null,
      [],
      "x",
      { resourceSpans: {} },
      { resourceSpans: [1] },
      { resourceSpans: [{ scopeSpans: {} }] },
      { resourceSpans: [{ scopeSpans: [null] }] },
      { resourceSpans: [{ scopeSpans: [{ spans: {} }] }] },
      { resourceSpans: [{ scopeSpans: [{ spans: ["x"] }] }] },
    ]) {
      assert.equal(parseTraces(bad, T), null, JSON.stringify(bad));
    }
    assert.deepEqual(parseTraces({}, T), []);
    assert.deepEqual(parseTraces({ resourceSpans: [{}] }, T), []);
    const three = traces([span("a", []), span("b", []), span("c", [])]);
    assert.equal(parseTraces(three, T, 2), TOO_MANY);
    assert.equal(spansOf(three, T).length, 3);
  });

  it("時刻の無いスパンの fingerprint は、受けた時刻が違っても同じ", () => {
    const input = traces([{ name: "timeless", attributes: [str("tool_name", "Bash")] }]);
    const [a] = spansOf(input, T);
    const [b] = spansOf(input, T + 90_000);
    assert.equal(fingerprint(a), fingerprint(b));
    const [c] = spansOf(traces([span("timed", [])]), T);
    const [d] = spansOf(traces([span("timed", [])]), T + 90_000);
    assert.equal(fingerprint(c), fingerprint(d));
  });
});

// 空の記録 {} は、どの関数でもちょうど 1 行になる（メトリクスは、種類の分からない 1 行）
for (const { parse, keys } of [
  { parse: parseLogs, keys: ["resourceLogs", "scopeLogs", "logRecords"] },
  { parse: parseMetrics, keys: ["resourceMetrics", "scopeMetrics", "metrics"] },
  { parse: parseTraces, keys: ["resourceSpans", "scopeSpans", "spans"] },
]) {
  /** depth 段めの一覧を list にした要求（0 が resource、2 が記録） */
  const requestWith = (depth: number, list: unknown) =>
    keys
      .slice(0, depth)
      .reduceRight<unknown>((inner, key) => ({ [key]: [inner] }), { [keys[depth]]: list });
  const [resources, scopes, records] = keys;

  describe(`${parse.name} の入れ子と上限`, () => {
    keys.forEach((key, depth) => {
      it(`${key} が配列でない・要素がオブジェクトでないときは null。無い・null は空の一覧`, () => {
        for (const list of [{}, "x", 1, false, [1], [null], [[]], [{}, "x"]]) {
          assert.equal(parse(requestWith(depth, list), T), null, JSON.stringify(list));
        }
        for (const list of [undefined, null, []]) {
          assert.deepEqual(parse(requestWith(depth, list), T), [], JSON.stringify(list));
        }
      });
    });

    it("上限ちょうどは全件を返し、1 件超えは TOO_MANY。resource と scope をまたいで数える", () => {
      const scope = { [records]: [{}] };
      const exact = [{ [scopes]: [scope, scope] }, { [scopes]: [scope] }];
      const rows = parse({ [resources]: exact }, T, 3);
      assert.ok(Array.isArray(rows), "上限ちょうどは一覧になる");
      assert.equal(rows.length, 3);
      assert.equal(parse({ [resources]: [...exact, { [scopes]: [scope] }] }, T, 3), TOO_MANY);
    });

    it("崩れた記録と上限は、先に当たったほうを返す", () => {
      assert.equal(parse(requestWith(2, [{}, {}, "x"]), T, 2), null);
      assert.equal(parse(requestWith(2, [{}, {}, {}, "x"]), T, 2), TOO_MANY);
      const over = { [scopes]: [{ [records]: [{}, {}, {}] }] };
      assert.equal(parse({ [resources]: [over, 1] }, T, 2), TOO_MANY);
      assert.equal(parse({ [resources]: [1, over] }, T, 2), null);
    });
  });
}

describe("parseMetrics の dataPoints", () => {
  const request = (...metrics: unknown[]) => ({
    resourceMetrics: [
      {
        resource: { attributes: [int("factory.issue", 7), str("session.id", "s1")] },
        scopeMetrics: [{ metrics }],
      },
    ],
  });
  const gauge = (dataPoints: unknown) => ({ name: "g", unit: "1", gauge: { dataPoints } });

  it("配列でない・無い・空のときは、値の無い 1 行を残す", () => {
    for (const dataPoints of [{}, "x", 1, undefined, null, []]) {
      assert.deepEqual(
        parseMetrics(request(gauge(dataPoints)), T),
        [
          {
            name: "g",
            unit: "1",
            kind: "gauge",
            temporality: null,
            resource: { "factory.issue": 7, "session.id": "s1" },
            value: null,
            count: null,
            startAt: null,
            at: T,
            timeKnown: false,
            sessionId: "s1",
            issue: 7,
            round: null,
            origin: null,
            attributes: {},
            attributeKeys: [],
          },
        ],
        JSON.stringify(dataPoints),
      );
    }
  });

  it("値の無い 1 行も、点と合わせて上限に数える", () => {
    const metrics = [gauge([{}]), gauge("x"), gauge([]), { name: "new.kind" }];
    assert.equal(pointsOf(request(...metrics), T).length, 4);
    assert.equal((parseMetrics(request(...metrics), T, 4) as unknown[]).length, 4);
    assert.equal(parseMetrics(request(...metrics), T, 3), TOO_MANY);
    assert.equal(parseMetrics(request(gauge("x"), gauge([{}])), T, 1), TOO_MANY);
  });

  it("要素がオブジェクトでないときは null。上限とは、先に当たったほうを返す", () => {
    for (const bad of [1, "x", null, []]) {
      assert.equal(parseMetrics(request(gauge([bad])), T), null, JSON.stringify(bad));
    }
    assert.equal(parseMetrics(request(gauge([{}, 1])), T, 1), null);
    assert.equal(parseMetrics(request(gauge([{}, {}, 1])), T, 1), TOO_MANY);
  });
});
