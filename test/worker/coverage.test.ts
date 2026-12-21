/**
 * Fallow Cloud へ送る口（src/telemetry/coverage.ts）。送り先は偽の fetch で受け、外へは出ない。鍵と SHA は作り物。
 */
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { recordCoverage, recordError, withCoverage } from "../../src/telemetry/coverage.ts";

type Sent = {
  batch: { routeUsage?: { routes: { route: string; method: string; requests: number }[] } }[];
  errors?: { message: string; route?: string; handled: boolean }[];
};

const active = {
  ...env,
  BEACON_API_KEY: "test-beacon-key",
  GIT_SHA: "0123456789abcdef0123456789abcdef01234567",
} as unknown as Env;

const AT = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } };
const FAKE_COVERAGE = {
  "src/fake.ts": {
    path: "src/fake.ts",
    statementMap: {},
    fnMap: { "0": { name: "fake", line: 1, decl: AT, loc: AT } },
    branchMap: {},
    s: {},
    f: { "0": 1 },
    b: {},
  },
};

const sent: Sent[] = [];
const waits: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (promise: Promise<unknown>) => void waits.push(promise),
} as unknown as ExecutionContext;

async function settle(): Promise<void> {
  while (waits.length > 0) await waits.shift();
}

async function bodyOf(init: RequestInit | undefined): Promise<Sent> {
  const gzip = new Headers(init?.headers).get("content-encoding") === "gzip";
  const raw = new Response(init?.body);
  if (!gzip || raw.body === null) return await raw.json();
  return await new Response(raw.body.pipeThrough(new DecompressionStream("gzip"))).json();
}

type Handlers = Parameters<typeof withCoverage>[0];

const handler = withCoverage<Handlers>(
  {
    fetch(request: Request): Promise<Response> {
      if (new URL(request.url).pathname === "/boom")
        return Promise.reject(new TypeError("boom for test"));
      return Promise.resolve(new Response("ok"));
    },
    scheduled: () => Promise.reject(new RangeError("cron for test")),
    queue: () => Promise.resolve(),
  },
  (request) => {
    const { pathname } = new URL(request.url);
    return pathname === "/nope" ? null : pathname;
  },
);

const routesSent = () =>
  sent.flatMap((body) => body.batch.flatMap((payload) => payload.routeUsage?.routes ?? []));
const errorsSent = () => sent.flatMap((body) => body.errors ?? []);

describe("withCoverage（鍵と計数があるとき）", () => {
  let hadCoverage = false;

  beforeAll(() => {
    // カバレッジを取らない回（pnpm test）では計数が無いので、作り物を置く（計数が空だと、beacon は誤りも送らない）
    hadCoverage = "__coverage__" in globalThis;
    if (!hadCoverage) Object.assign(globalThis, { __coverage__: FAKE_COVERAGE });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      expect(new URL(url).host, "Fallow Cloud の外へは送らない").toBe("api.fallow.cloud");
      sent.push(await bodyOf(init));
      return Response.json({}, { status: 202 });
    });
  });

  afterAll(() => {
    vi.restoreAllMocks();
    if (!hadCoverage) Reflect.deleteProperty(globalThis, "__coverage__");
  });

  it("合ったルートを数えて送る。合わない道（404）は数えない", async () => {
    const hit = await handler.fetch(new Request("https://worker.example/health"), active, ctx);
    const miss = await handler.fetch(new Request("https://worker.example/nope"), active, ctx);
    await settle();

    expect(hit.status).toBe(200);
    expect(miss.status).toBe(200);
    expect(routesSent(), "isolate の最初の呼び出しで、合ったルートだけを送る").toEqual([
      expect.objectContaining({ route: "/health", method: "GET", requests: 1 }),
    ]);
  });

  it("入り口から投げられた誤りは、数えたうえで、そのまま投げ直す", async () => {
    await expect(
      handler.fetch(new Request("https://worker.example/boom"), active, ctx),
    ).rejects.toThrow("boom for test");
    await expect(handler.scheduled({} as ScheduledController, active, ctx)).rejects.toThrow(
      "cron for test",
    );
    recordError(active, new Error("caught for test"), "alarm");
    await handler.queue({} as MessageBatch, active, ctx);
    recordCoverage(active, ctx);
    await settle();

    expect(errorsSent()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: "boom for test", route: "GET /boom", handled: false }),
        expect.objectContaining({ message: "cron for test", route: "scheduled", handled: false }),
        expect.objectContaining({ message: "caught for test", route: "alarm", handled: true }),
      ]),
    );
    expect(routesSent(), "投げられた呼び出しも、Cron・キューの終わりにルートとして送る").toEqual(
      expect.arrayContaining([expect.objectContaining({ route: "/boom", method: "GET" })]),
    );
  });
});
