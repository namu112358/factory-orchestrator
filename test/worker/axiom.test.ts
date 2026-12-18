/**
 * OTel の細かい記録を Axiom へ流す。受け口がキューに入れ、受け手が偽の Axiom の受け口へ送ることを確かめる。
 * 値はすべて作り物（本物のホスト名・データセット・トークンではない）。キューは偽の口で受け、受け手に batch として渡す。
 */
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { promiseOf } from "../../src/flow/core/promise.ts";
import { handleAxiomBatch } from "../../src/telemetry/axiom.ts";
import { AXIOM_MAX_RETRIES, type AxiomMessage } from "../../src/telemetry/core/axiom.ts";
import {
  handleOtlpLogs,
  handleOtlpMetrics,
  handleOtlpTraces,
  type OtlpEnv,
} from "../../src/telemetry/otlp.ts";
import { handleState } from "../../src/telemetry/state.ts";
import { Factory } from "./support/factory.ts";
import { start } from "./support/plan-flow.ts";

const OTLP_KEY = "test-otlp-key";
const AXIOM = {
  AXIOM_DOMAIN: "axiom.invalid",
  AXIOM_TOKEN: "test-axiom-token",
  AXIOM_DATASET_LOGS: "test-otel-logs",
  AXIOM_DATASET_TRACES: "test-otel-traces",
  AXIOM_DATASET_METRICS: "test-otel-metrics",
};
/** キューの 1 件の上限（Cloudflare Queues の 128KB） */
const QUEUE_MESSAGE_LIMIT = 128 * 1024;

const str = (key: string, v: string) => ({ key, value: { stringValue: v } });
const int = (key: string, v: number) => ({ key, value: { intValue: String(v) } });
const T = Date.UTC(2026, 11, 17, 1, 0, 0);

let seq = 0;
const newSession = () => `session-axiom-${Date.now()}-${++seq}`;

/** キューの代わりに、入れた件を控える口 */
function fakeQueue() {
  const sent: { body: AxiomMessage; contentType?: string | undefined }[] = [];
  let down = false;
  const queue = {
    send: (body: AxiomMessage, options?: QueueSendOptions) =>
      promiseOf(() => {
        if (down) throw new Error("キューに入れられない（試験）");
        sent.push({ body, contentType: options?.contentType });
      }),
  } as unknown as Env["AXIOM_QUEUE"];
  return {
    queue,
    sent,
    setDown: (v: boolean) => {
      down = v;
    },
  };
}

/** 偽の Axiom の受け口。答えの状態を変えられる（null は届かない） */
function fakeAxiom() {
  const calls: { url: string; headers: Record<string, string>; body: unknown }[] = [];
  let status: number | null = 200;
  const fetch = (input: RequestInfo | URL, init?: RequestInit) =>
    promiseOf(() => {
      if (status === null) throw new Error("届かない（試験）");
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const raw = init?.body as Uint8Array;
      calls.push({ url: String(input), headers, body: JSON.parse(new TextDecoder().decode(raw)) });
      return new Response(status >= 300 ? "error" : "{}", { status });
    });
  return {
    fetch,
    calls,
    setStatus: (s: number | null) => {
      status = s;
    },
  };
}

function request(path: string, payload: unknown) {
  return new Request(`https://worker.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${OTLP_KEY}` },
    body: JSON.stringify(payload),
  });
}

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

const record = (name: string, session: string, sequence: number, extra: unknown[] = []) => ({
  timeUnixNano: `${T + sequence}000000`,
  body: { stringValue: `claude_code.${name}` },
  attributes: [
    str("event.name", name),
    str("session.id", session),
    int("event.sequence", sequence),
    ...extra,
  ],
});

let spanSeq = 0;
function traces(session: string, resource: unknown[] = []) {
  const spanId = (++spanSeq).toString(16).padStart(16, "0");
  return {
    resourceSpans: [
      {
        resource: { attributes: [str("service.name", "claude-code"), ...resource] },
        scopeSpans: [
          {
            scope: { name: "com.anthropic.claude_code" },
            spans: [
              {
                traceId: "0af7651916cd43dd8448eb211c80319c",
                spanId,
                name: "claude_code.tool",
                startTimeUnixNano: `${T}000000`,
                endTimeUnixNano: `${T + 5}000000`,
                attributes: [str("session.id", session)],
              },
            ],
          },
        ],
      },
    ],
  };
}

function metrics(session: string, resource: unknown[] = []) {
  return {
    resourceMetrics: [
      {
        resource: { attributes: [str("service.name", "claude-code"), ...resource] },
        scopeMetrics: [
          {
            scope: { name: "com.anthropic.claude_code" },
            metrics: [
              {
                name: "claude_code.cost.usage",
                unit: "USD",
                sum: {
                  aggregationTemporality: 1,
                  dataPoints: [
                    {
                      asDouble: 0.25,
                      timeUnixNano: `${T}000000`,
                      attributes: [str("session.id", session)],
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
}

let messageSeq = 0;
/** 控えた件を、受け手に 1 つの batch で渡す */
async function deliver(
  e: OtlpEnv,
  bodies: AxiomMessage[],
  axiom: ReturnType<typeof fakeAxiom>,
  attempts = 1,
) {
  const batch = createMessageBatch(
    "routines-metrics-axiom",
    bodies.map((body) => ({ id: `a-${++messageSeq}`, timestamp: new Date(), body, attempts })),
  );
  const delays: (number | undefined)[] = [];
  for (const message of batch.messages) {
    const retry = message.retry.bind(message);
    Object.defineProperty(message, "retry", {
      value: (options?: QueueRetryOptions) => {
        delays.push(options?.delaySeconds);
        retry(options);
      },
    });
  }
  const ctx = createExecutionContext();
  await handleAxiomBatch(batch, e, { fetch: axiom.fetch });
  return { ...(await getQueueResult(batch, ctx)), delays };
}

const resourceAttrs = (body: unknown) =>
  Object.fromEntries(
    (
      (body as Record<string, { resource: { attributes: { key: string; value: unknown }[] } }[]>)[
        Object.keys(body as object)[0]
      ][0].resource.attributes ?? []
    ).map((a) => [a.key, a.value]),
  );

async function stateOf(e: OtlpEnv) {
  const response = await handleState(
    new Request("https://worker.example/state", {
      headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
    }),
    e,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { axiom?: Record<string, unknown>; unavailable: string[] };
}

/** 回 1 を取った実装中の Issue と、その指揮に向けた受け口の env（Axiom の設定と偽のキュー付き） */
async function working(issue: number, vars: Record<string, string> = AXIOM) {
  const f = await Factory.create("live");
  await start(f, issue);
  const q = fakeQueue();
  const e: OtlpEnv = { ...f.workerEnv(), OTLP_KEY, ...vars, AXIOM_QUEUE: q.queue };
  return { f, q, e, session: `session-${issue}-1` };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("設定があるとき、受けた記録を Axiom へ流す", () => {
  it("logs・traces・metrics のそれぞれが、種類に合う宛先・データセットのヘッダーで、Issue と回を足して送られる", async () => {
    const issue = 3201;
    const { q, e } = await working(issue);
    const session = newSession();
    const factory = [int("factory.issue", issue), int("factory.round", 1)];
    expect(
      (
        await handleOtlpLogs(
          request("/otlp/v1/logs", logs([record("tool_result", session, 1)], factory)),
          e,
        )
      ).status,
    ).toBe(200);
    expect(
      (await handleOtlpTraces(request("/otlp/v1/traces", traces(session, factory)), e)).status,
    ).toBe(200);
    expect(
      (await handleOtlpMetrics(request("/otlp/v1/metrics", metrics(session, factory)), e)).status,
    ).toBe(200);

    expect(q.sent.map((s) => s.body.kind)).toEqual(["logs", "traces", "metrics"]);
    expect(
      q.sent.every((s) => s.contentType === "v8"),
      "バイト列のまま入れる",
    ).toBe(true);

    const axiom = fakeAxiom();
    const result = await deliver(
      e,
      q.sent.map((s) => s.body),
      axiom,
    );
    expect(result.explicitAcks).toHaveLength(3);
    expect(result.retryMessages).toHaveLength(0);
    expect(axiom.calls.map((c) => c.url)).toEqual([
      "https://axiom.invalid/v1/logs",
      "https://axiom.invalid/v1/traces",
      "https://axiom.invalid/v1/metrics",
    ]);
    for (const c of axiom.calls) {
      expect(c.headers.authorization).toBe("Bearer test-axiom-token");
      expect(c.headers["content-type"]).toBe("application/json");
    }
    expect(axiom.calls[0].headers["x-axiom-dataset"]).toBe("test-otel-logs");
    expect(axiom.calls[1].headers["x-axiom-dataset"]).toBe("test-otel-traces");
    expect(axiom.calls[2].headers["x-axiom-metrics-dataset"]).toBe("test-otel-metrics");
    expect(axiom.calls[2].headers["x-axiom-dataset"]).toBeUndefined();
    for (const c of axiom.calls) {
      const attrs = resourceAttrs(c.body);
      expect(attrs["factory.issue"]).toEqual({ intValue: String(issue) });
      expect(attrs["factory.round"]).toEqual({ intValue: "1" });
    }

    const state = await stateOf(e);
    expect(state.axiom).toMatchObject({
      enabled: true,
      enqueued: 3,
      sent: 3,
      gaveUp: 0,
      pending: 0,
    });
  });

  it("記録に factory.* が無くても、/claim で名乗ったセッションなら、送る本文に Issue と回が足される（3 つの種類とも）", async () => {
    const issue = 3202;
    const { q, e, session } = await working(issue);
    await handleOtlpLogs(request("/otlp/v1/logs", logs([record("tool_result", session, 1)])), e);
    await handleOtlpTraces(request("/otlp/v1/traces", traces(session)), e);
    await handleOtlpMetrics(request("/otlp/v1/metrics", metrics(session)), e);
    const axiom = fakeAxiom();
    await deliver(
      e,
      q.sent.map((s) => s.body),
      axiom,
    );
    expect(axiom.calls).toHaveLength(3);
    for (const c of axiom.calls) {
      const attrs = resourceAttrs(c.body);
      expect(attrs["factory.issue"]).toEqual({ stringValue: String(issue) });
      expect(attrs["factory.round"]).toEqual({ stringValue: "1" });
    }
  });

  it("名乗っていないセッションの記録は、足さずにそのまま送る", async () => {
    const { q, e } = await working(3203);
    await handleOtlpLogs(
      request("/otlp/v1/logs", logs([record("tool_result", newSession(), 1)])),
      e,
    );
    expect(q.sent).toHaveLength(1);
    const body = JSON.parse(new TextDecoder().decode(q.sent[0].body.body));
    expect(resourceAttrs(body)["factory.issue"]).toBeUndefined();
  });

  it("128KB を超える本文は、記録の件数で分けて複数の件で送られ、合わせると元の記録がすべて届く", async () => {
    const issue = 3204;
    const { q, e, session } = await working(issue);
    const filler = "x".repeat(2_000);
    const records = Array.from({ length: 200 }, (_, i) =>
      record("tool_result", session, i + 1, [str("note", `${i}:${filler}`)]),
    );
    const payload = logs(records);
    expect(JSON.stringify(payload).length).toBeGreaterThan(QUEUE_MESSAGE_LIMIT);
    expect((await handleOtlpLogs(request("/otlp/v1/logs", payload), e)).status).toBe(200);

    expect(q.sent.length).toBeGreaterThan(1);
    for (const s of q.sent) expect(s.body.body.byteLength).toBeLessThan(QUEUE_MESSAGE_LIMIT);

    const axiom = fakeAxiom();
    await deliver(
      e,
      q.sent.map((s) => s.body),
      axiom,
    );
    const got = axiom.calls.flatMap((c) =>
      (c.body as ReturnType<typeof logs>).resourceLogs.flatMap((r) =>
        r.scopeLogs.flatMap((s) =>
          s.logRecords.map((x) =>
            (x as { attributes: { key: string; value: { intValue: string } }[] }).attributes.find(
              (a) => a.key === "event.sequence",
            ),
          ),
        ),
      ),
    );
    expect(got.map((a) => a?.value.intValue)).toEqual(records.map((_, i) => String(i + 1)));
    for (const c of axiom.calls) {
      expect(resourceAttrs(c.body)["factory.issue"], "分けた件のどれにも Issue が入る").toEqual({
        stringValue: String(issue),
      });
    }
    const state = await stateOf(e);
    expect(state.axiom).toMatchObject({ enqueued: q.sent.length, sent: q.sent.length, pending: 0 });
  });
});

describe("Axiom が落ちているとき", () => {
  it("受け口は今と同じ成功を返し、生存の印は指揮に渡る。受け手は試し直し、上限で諦めて /state の gaveUp が増える", async () => {
    const issue = 3205;
    const { f, q, e, session } = await working(issue);
    const response = await handleOtlpLogs(
      request("/otlp/v1/logs", logs([record("tool_result", session, 1)])),
      e,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(
      f.received.some((d) => d.deliveryId.startsWith(`otlp:${issue}:1:`)),
      "生存の印",
    ).toBe(true);

    const axiom = fakeAxiom();
    for (const status of [500, 503, 429, null]) {
      axiom.setStatus(status);
      const first = await deliver(e, [q.sent[0].body], axiom, 1);
      expect(first.retryMessages, String(status)).toHaveLength(1);
      expect(first.delays).toEqual([30]);
      expect(first.explicitAcks).toHaveLength(0);
    }
    const before = (await stateOf(e)).axiom!;
    axiom.setStatus(503);
    const last = await deliver(e, [q.sent[0].body], axiom, AXIOM_MAX_RETRIES + 1);
    expect(last.retryMessages).toHaveLength(0);
    expect(last.explicitAcks).toHaveLength(1);
    const after = (await stateOf(e)).axiom!;
    expect(after.gaveUp).toBe((before.gaveUp as number) + 1);
    expect(after).toMatchObject({ enqueued: 1, sent: 0, pending: 0 });
  });

  it("429 以外の 4xx は試し直さず諦める", async () => {
    const { q, e, session } = await working(3206);
    await handleOtlpLogs(request("/otlp/v1/logs", logs([record("tool_result", session, 1)])), e);
    const axiom = fakeAxiom();
    axiom.setStatus(403);
    const result = await deliver(e, [q.sent[0].body], axiom, 1);
    expect(result.retryMessages).toHaveLength(0);
    expect(result.explicitAcks).toHaveLength(1);
    expect((await stateOf(e)).axiom).toMatchObject({ gaveUp: 1, pending: 0 });
  });

  it("キューに入れられなくても、受け口の答えと生存の印は変わらず、入れられなかった数を数える", async () => {
    const issue = 3207;
    const { f, q, e, session } = await working(issue);
    q.setDown(true);
    const response = await handleOtlpLogs(
      request("/otlp/v1/logs", logs([record("tool_result", session, 1)])),
      e,
    );
    expect(response.status).toBe(200);
    expect(f.received.some((d) => d.deliveryId.startsWith(`otlp:${issue}:1:`))).toBe(true);
    expect((await stateOf(e)).axiom).toMatchObject({
      enqueued: 0,
      gaveUp: 1,
      gaveUpBy: { consumer: 0, tooLarge: 0, enqueueFailed: 1 },
    });
  });
});

describe("設定が 1 つでも欠けるとき", () => {
  for (const missing of Object.keys(AXIOM)) {
    it(`${missing} が無ければ、キューに何も入らず、答え・D1 の行・生存の印は今と同じ`, async () => {
      const issue = 3210 + Object.keys(AXIOM).indexOf(missing);
      const vars: Record<string, string> = { ...AXIOM };
      delete vars[missing];
      const { f, q, e, session } = await working(issue, vars);
      const payload = logs([record("tool_result", session, 1)]);
      const response = await handleOtlpLogs(request("/otlp/v1/logs", payload), e);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
      await handleOtlpTraces(request("/otlp/v1/traces", traces(session)), e);
      await handleOtlpMetrics(request("/otlp/v1/metrics", metrics(session)), e);
      expect(q.sent, "キューに何も入らない").toHaveLength(0);
      expect(
        f.received.some((d) => d.deliveryId.startsWith(`otlp:${issue}:1:`)),
        "生存の印",
      ).toBe(true);
      const rows = await env.DB.prepare(
        "SELECT name, issue, run FROM otel_events WHERE session_id = ?",
      )
        .bind(session)
        .all();
      expect(rows.results).toEqual([{ name: "claude_code.tool_result", issue: null, run: null }]);
      const spans = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM otel_spans WHERE session_id = ?",
      )
        .bind(session)
        .first<{ n: number }>();
      expect(spans?.n).toBe(1);
      const points = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM otel_metrics WHERE session_id = ?",
      )
        .bind(session)
        .first<{ n: number }>();
      expect(points?.n).toBe(1);
      expect((await stateOf(e)).axiom).toMatchObject({ enabled: false, enqueued: 0 });
    });
  }
});
