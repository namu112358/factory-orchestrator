/**
 * OTel の細かい記録を Axiom へ流す。受け口が、答えを返した後に偽の Axiom の受け口へ直に送ることを確かめる。
 * 値はすべて作り物（本物のホスト名・データセット・トークンではない）。Axiom への fetch は偽の口に差し替える。
 */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { promiseOf } from "../../src/flow/core/promise.ts";
import { type AxiomDeps, sendAxiom } from "../../src/telemetry/axiom.ts";
import {
  AXIOM_ATTEMPTS,
  AXIOM_CHUNK_BYTES,
  AXIOM_DEADLINE_MS,
} from "../../src/telemetry/core/axiom.ts";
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
const AXIOM_HOST = "axiom.invalid";
const AXIOM = {
  AXIOM_DOMAIN: AXIOM_HOST,
  AXIOM_TOKEN: "test-axiom-token",
  AXIOM_DATASET_LOGS: "test-otel-logs",
  AXIOM_DATASET_TRACES: "test-otel-traces",
  AXIOM_DATASET_METRICS: "test-otel-metrics",
};

const str = (key: string, v: string) => ({ key, value: { stringValue: v } });
const int = (key: string, v: number) => ({ key, value: { intValue: String(v) } });
const T = Date.UTC(2026, 11, 17, 1, 0, 0);

let seq = 0;
const newSession = () => `session-axiom-${Date.now()}-${++seq}`;

type AxiomCall = {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  bytes: number;
  signal: unknown;
};

/**
 * 偽の Axiom の受け口。答えの状態を、回ごとに並べて変えられる（null は届かない。並びが尽きたら最後の状態のまま）。
 * Axiom の宛先でない呼び出しは、元の fetch に渡す
 */
function fakeAxiom(statuses: (number | null)[] = [200]) {
  const calls: AxiomCall[] = [];
  const original = globalThis.fetch;
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (new URL(url).host !== AXIOM_HOST) return original(input, init);
    return promiseOf(() => {
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const raw = init?.body as string;
      calls.push({
        url,
        headers,
        body: JSON.parse(raw),
        bytes: new TextEncoder().encode(raw).byteLength,
        signal: init?.signal,
      });
      if (status === null) throw new Error("届かない（試験）");
      return new Response(status >= 300 ? "error" : "{}", { status });
    });
  };
  return { fetch, calls };
}

/** 受け口が使う fetch を、偽の Axiom に差し替える */
function stubAxiom(statuses?: (number | null)[]) {
  const axiom = fakeAxiom(statuses);
  vi.stubGlobal("fetch", axiom.fetch);
  return axiom;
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

/** 回 1 を取った実装中の Issue と、そのオーケストレーターに向けた受け口の env（Axiom の設定付き） */
async function working(issue: number, vars: Record<string, string> = AXIOM) {
  const f = await Factory.create("live");
  await start(f, issue);
  const e: OtlpEnv = { ...f.workerEnv(), OTLP_KEY, ...vars };
  return { f, e, session: `session-${issue}-1` };
}

/** 試し直しの間を待たない。時計は、呼ばれるたびに step ずつ進める。セッションの回は引かない */
function quickDeps(
  axiom: ReturnType<typeof fakeAxiom>,
  step = 0,
): AxiomDeps & { lookup: () => Promise<null> } {
  let now = T;
  return {
    fetch: axiom.fetch,
    sleep: () => Promise.resolve(),
    now: () => (now += step),
    lookup: () => Promise.resolve(null),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("設定があるとき、受けた記録を Axiom へ流す", () => {
  it("logs・traces・metrics のそれぞれが、種類に合う宛先・データセットのヘッダーで、Issue と回を足して送られる", async () => {
    const issue = 3201;
    const { e } = await working(issue);
    const axiom = stubAxiom();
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

    expect(axiom.calls.map((c) => c.url)).toEqual([
      "https://axiom.invalid/v1/logs",
      "https://axiom.invalid/v1/traces",
      "https://axiom.invalid/v1/metrics",
    ]);
    for (const c of axiom.calls) {
      expect(c.headers.authorization).toBe("Bearer test-axiom-token");
      expect(c.headers["content-type"]).toBe("application/json");
      expect(c.signal, "待ちの上限を付ける").toBeInstanceOf(AbortSignal);
    }
    expect(axiom.calls[0].headers["x-axiom-dataset"]).toBe("test-otel-logs");
    expect(axiom.calls[1].headers["x-axiom-dataset"]).toBe("test-otel-traces");
    expect(axiom.calls[2].headers["x-axiom-metrics-dataset"]).toBe("test-otel-metrics");
    expect(axiom.calls[2].headers["x-axiom-dataset"]).toBeUndefined();
    for (const c of axiom.calls) {
      const attrs = resourceAttrs(c.body);
      expect(attrs["factory.issue"]).toEqual({ intValue: String(issue) });
      expect(attrs["factory.round"]).toEqual({ intValue: "1" });
      expect(attrs["factory.repository"], "この Worker のリポジトリ").toEqual({
        stringValue: e.GITHUB_REPOSITORY,
      });
    }

    const state = await stateOf(e);
    expect(state.axiom).toEqual({
      enabled: true,
      attempted: 3,
      sent: 3,
      gaveUp: 0,
      gaveUpBy: { response: 0, tooLarge: 0 },
    });
  });

  it("記録に factory.* が無くても、/claim で名乗ったセッションなら、送る本文に Issue と回が足される（3 つの種類とも）", async () => {
    const issue = 3202;
    const { e, session } = await working(issue);
    const axiom = stubAxiom();
    await handleOtlpLogs(request("/otlp/v1/logs", logs([record("tool_result", session, 1)])), e);
    await handleOtlpTraces(request("/otlp/v1/traces", traces(session)), e);
    await handleOtlpMetrics(request("/otlp/v1/metrics", metrics(session)), e);
    expect(axiom.calls).toHaveLength(3);
    for (const c of axiom.calls) {
      const attrs = resourceAttrs(c.body);
      expect(attrs["factory.issue"]).toEqual({ stringValue: String(issue) });
      expect(attrs["factory.round"]).toEqual({ stringValue: "1" });
    }
  });

  it("名乗っていないセッションの記録は、足さずにそのまま送る", async () => {
    const { e } = await working(3203);
    const axiom = stubAxiom();
    await handleOtlpLogs(
      request("/otlp/v1/logs", logs([record("tool_result", newSession(), 1)])),
      e,
    );
    expect(axiom.calls).toHaveLength(1);
    expect(resourceAttrs(axiom.calls[0].body)["factory.issue"]).toBeUndefined();
    expect(
      resourceAttrs(axiom.calls[0].body)["factory.repository"],
      "回が分からなくてもリポジトリは足す",
    ).toEqual({ stringValue: e.GITHUB_REPOSITORY });
  });

  it("上限を超える本文は、記録の件数で分けて複数の POST で送られ、合わせると元の記録がすべて届く", async () => {
    const issue = 3204;
    const { e, session } = await working(issue);
    const axiom = stubAxiom();
    const filler = "x".repeat(2_000);
    const records = Array.from({ length: 200 }, (_, i) =>
      record("tool_result", session, i + 1, [str("note", `${i}:${filler}`)]),
    );
    const payload = logs(records);
    expect(JSON.stringify(payload).length).toBeGreaterThan(AXIOM_CHUNK_BYTES);
    expect((await handleOtlpLogs(request("/otlp/v1/logs", payload), e)).status).toBe(200);

    expect(axiom.calls.length).toBeGreaterThan(1);
    for (const c of axiom.calls) expect(c.bytes).toBeLessThanOrEqual(AXIOM_CHUNK_BYTES);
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
      expect(resourceAttrs(c.body)["factory.issue"], "分けた本文のどれにも Issue が入る").toEqual({
        stringValue: String(issue),
      });
    }
    const state = await stateOf(e);
    expect(state.axiom).toMatchObject({
      attempted: axiom.calls.length,
      sent: axiom.calls.length,
      gaveUp: 0,
    });
  });

  it("Worker の ctx があれば、答えを返した後に送る（Axiom の答えを待たずに答える）", async () => {
    const { e, session } = await working(3208);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const axiom = fakeAxiom();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      await gate;
      return axiom.fetch(input, init);
    });
    const ctx = createExecutionContext();
    const response = await handleOtlpLogs(
      request("/otlp/v1/logs", logs([record("tool_result", session, 1)])),
      e,
      ctx,
    );
    expect(response.status).toBe(200);
    expect(axiom.calls, "答えた時点では、まだ送れていない").toHaveLength(0);
    release();
    await waitOnExecutionContext(ctx);
    expect(axiom.calls).toHaveLength(1);
    expect((await stateOf(e)).axiom).toMatchObject({ attempted: 1, sent: 1 });
  });
});

describe("Axiom に付けるリポジトリ", () => {
  it("名乗っていないセッションの factory.repository は、作業フォルダのリポジトリが台帳にあれば台帳の名前、無ければ付かない。数は、今までのオーケストレーターに足す", async () => {
    const { e } = await working(3221);
    const name = `axiom-${Date.now()}`;
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'shadow', '{}', 0)",
    )
      .bind(`Owner/${name}`)
      .run();
    const vcs = (owner: string) => [
      str("vcs.owner.name", owner),
      str("vcs.repository.name", name),
      str("vcs.provider.name", "github"),
    ];
    const axiom = stubAxiom();
    for (const owner of ["owner", "stranger"]) {
      const body = logs([record("tool_result", newSession(), 1, vcs(owner))]);
      expect((await handleOtlpLogs(request("/otlp/v1/logs", body), e)).status).toBe(200);
    }
    await env.DB.exec("DELETE FROM repositories");
    expect(axiom.calls.map((c) => resourceAttrs(c.body)["factory.repository"])).toEqual([
      { stringValue: `Owner/${name}` },
      undefined,
    ]);
    expect((await stateOf(e)).axiom).toMatchObject({ attempted: 2, sent: 2 });
  });
});

describe("Axiom が落ちているとき", () => {
  it("受け口は今と同じ成功を返し、生存の印はオーケストレーターに渡り、諦めた数が増える", async () => {
    const issue = 3205;
    const { f, e, session } = await working(issue);
    const axiom = stubAxiom([403]);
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
    expect(axiom.calls).toHaveLength(1);
    expect((await stateOf(e)).axiom).toMatchObject({
      attempted: 1,
      sent: 0,
      gaveUp: 1,
      gaveUpBy: { response: 1, tooLarge: 0 },
    });
  });

  it("429・5xx・届かないときは、上限の回数まで試し直し、上限で諦める", async () => {
    for (const status of [500, 503, 429, null]) {
      const { e, session } = await working(3220 + [500, 503, 429, null].indexOf(status));
      const axiom = fakeAxiom([status]);
      await sendAxiom(e, "logs", logs([record("tool_result", session, 1)]), quickDeps(axiom));
      expect(axiom.calls, String(status)).toHaveLength(AXIOM_ATTEMPTS);
      expect((await stateOf(e)).axiom).toMatchObject({ attempted: 1, sent: 0, gaveUp: 1 });
    }
  });

  it("試し直しで届けば、送れた数に入る", async () => {
    const { e, session } = await working(3224);
    const axiom = fakeAxiom([503, null, 200]);
    await sendAxiom(e, "logs", logs([record("tool_result", session, 1)]), quickDeps(axiom));
    expect(axiom.calls).toHaveLength(3);
    expect((await stateOf(e)).axiom).toMatchObject({ attempted: 1, sent: 1, gaveUp: 0 });
  });

  it("期限までに試し直せなければ、回数の上限の前でも諦める", async () => {
    const { e, session } = await working(3225);
    const axiom = fakeAxiom([503]);
    await sendAxiom(
      e,
      "logs",
      logs([record("tool_result", session, 1)]),
      // 1 回めの答えの時点で、期限まで 1 秒しか残らない
      quickDeps(axiom, AXIOM_DEADLINE_MS - 1_000),
    );
    expect(axiom.calls).toHaveLength(1);
    expect((await stateOf(e)).axiom).toMatchObject({ attempted: 1, sent: 0, gaveUp: 1 });
  });

  it("429 以外の 4xx は試し直さず諦める", async () => {
    const { e, session } = await working(3206);
    const axiom = fakeAxiom([403, 200]);
    await sendAxiom(e, "logs", logs([record("tool_result", session, 1)]), quickDeps(axiom));
    expect(axiom.calls).toHaveLength(1);
    expect((await stateOf(e)).axiom).toMatchObject({ sent: 0, gaveUp: 1 });
  });
});

describe("設定が 1 つでも欠けるとき", () => {
  for (const missing of Object.keys(AXIOM)) {
    it(`${missing} が無ければ、何も送らず、答え・D1 の行・生存の印は今と同じ`, async () => {
      const issue = 3210 + Object.keys(AXIOM).indexOf(missing);
      const vars: Record<string, string> = { ...AXIOM };
      delete vars[missing];
      const { f, e, session } = await working(issue, vars);
      const axiom = stubAxiom();
      const payload = logs([record("tool_result", session, 1)]);
      const response = await handleOtlpLogs(request("/otlp/v1/logs", payload), e);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
      await handleOtlpTraces(request("/otlp/v1/traces", traces(session)), e);
      await handleOtlpMetrics(request("/otlp/v1/metrics", metrics(session)), e);
      expect(axiom.calls, "何も送らない").toHaveLength(0);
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
      expect((await stateOf(e)).axiom).toMatchObject({ enabled: false, attempted: 0 });
    });
  }
});
