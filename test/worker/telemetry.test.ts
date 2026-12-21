import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fallow = vi.hoisted(() => {
  const beacon = { recordRequest: vi.fn(), flush: vi.fn(async () => {}) };
  const routes = { start: vi.fn(), trackRoute: vi.fn(), flush: vi.fn(async () => {}) };
  return {
    beacon,
    routes,
    createCloudflareBeacon: vi.fn((_config: unknown) => beacon),
    createRouteUsage: vi.fn((_config: unknown) => routes),
    withErrorCapture: vi.fn((config: object) => ({ ...config, capture: true })),
    withErrorBreakdown: vi.fn((config: object) => ({ ...config, breakdown: true })),
    withWallTime: vi.fn((config: object) => ({ ...config, wallTime: true })),
    captureError: vi.fn(),
    captureRequestError: vi.fn(),
  };
});

vi.mock("@fallow-cli/beacon/cloudflare", () => ({
  createCloudflareBeacon: fallow.createCloudflareBeacon,
}));
vi.mock("@fallow-cli/beacon/routes", () => ({ createRouteUsage: fallow.createRouteUsage }));
vi.mock("@fallow-cli/beacon/errors", () => ({
  withErrorCapture: fallow.withErrorCapture,
  captureError: fallow.captureError,
  captureRequestError: fallow.captureRequestError,
}));
vi.mock("@fallow-cli/beacon/errors-breakdown", () => ({
  withErrorBreakdown: fallow.withErrorBreakdown,
}));
vi.mock("@fallow-cli/beacon/wall-time", () => ({ withWallTime: fallow.withWallTime }));

type Telemetry = typeof import("../../src/telemetry/coverage.ts");

const SENDING = { BEACON_API_KEY: "test-beacon-key", GIT_SHA: "a".repeat(40) } as unknown as Env;
const SILENT = {} as unknown as Env;

function contextOf(): ExecutionContext & { waitUntil: ReturnType<typeof vi.fn> } {
  return { waitUntil: vi.fn(), passThroughOnException() {}, props: {} } as never;
}

function controllerOf(): ScheduledController {
  return { cron: "0 * * * *", scheduledTime: 0, noRetry() {} } as ScheduledController;
}

const BATCH = { queue: "q", messages: [] } as unknown as MessageBatch;

/** isolate に 1 つの状態を持つので、テストごとに読み直す */
async function freshTelemetry(): Promise<Telemetry> {
  vi.resetModules();
  return await import("../../src/telemetry/coverage.ts");
}

function handlersThat(fail: boolean) {
  const failure = new Error("受け手の失敗");
  const run = (): Promise<void> => (fail ? Promise.reject(failure) : Promise.resolve());
  return {
    failure,
    handlers: {
      async fetch(_request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
        await run();
        return new Response("ok", { status: 202 });
      },
      scheduled: (_controller: ScheduledController, _env: Env, _ctx?: ExecutionContext) => run(),
      queue: (_batch: MessageBatch, _env: Env, _ctx?: ExecutionContext) => run(),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // カバレッジの実行では istanbul の計数がもうあるので、上書きしない（計数を失う）
  if (!("__coverage__" in globalThis)) vi.stubGlobal("__coverage__", {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("送らない設定（鍵が無い）", () => {
  it("beacon を作らず、受け手の結果も失敗もそのまま返し、誤りもルートも数えない", async () => {
    const telemetry = await freshTelemetry();
    const ok = telemetry.withCoverage(handlersThat(false).handlers);
    const response = await ok.fetch(new Request("https://worker.example/x"), SILENT, contextOf());
    const { failure, handlers } = handlersThat(true);
    const failing = telemetry.withCoverage(handlers);

    await expect(failing.scheduled(controllerOf(), SILENT), "同じ誤りを投げ直す").rejects.toBe(
      failure,
    );
    telemetry.reportCaughtError(new Error("x"), "alarm");
    telemetry.trackRoute("/x", "GET", 200);

    expect(response.status, "受け手の答えを返す").toBe(202);
    expect(fallow.createCloudflareBeacon, "beacon を作らない").not.toHaveBeenCalled();
    expect(fallow.createRouteUsage, "ルートの数え手を作らない").not.toHaveBeenCalled();
    expect(fallow.captureRequestError, "投げた誤りを数えない").not.toHaveBeenCalled();
    expect(fallow.captureError, "受け止めた誤りを数えない").not.toHaveBeenCalled();
  });
});

describe("送る設定", () => {
  it("beacon は isolate に 1 つだけ作り、誤りを集める口と関数ごとの時間の口で包んだ設定を渡す", async () => {
    const telemetry = await freshTelemetry();
    telemetry.prepareTelemetry(SENDING);
    telemetry.prepareTelemetry(SENDING);

    expect(fallow.createCloudflareBeacon, "beacon を 1 度だけ作る").toHaveBeenCalledTimes(1);
    expect(
      fallow.createCloudflareBeacon.mock.calls[0]?.[0],
      "誤りの口と時間の口で包んだ設定",
    ).toMatchObject({
      apiKey: "test-beacon-key",
      capture: true,
      breakdown: true,
      wallTime: true,
    });
    expect(fallow.createRouteUsage.mock.calls[0]?.[0], "タイマーで送らない").toMatchObject({
      flushIntervalMs: 0,
    });
    expect(fallow.routes.start, "ルートの数え手を始める").toHaveBeenCalledTimes(1);
  });

  it("束ねに入ったパッケージの一覧があれば、送る前に依存として足す。無ければ送る物を変えない", async () => {
    const withPackages = await freshTelemetry();
    withPackages.prepareTelemetry({ ...SENDING, BUNDLED_PACKAGES: "valibot" } as unknown as Env);
    const config = fallow.createCloudflareBeacon.mock.calls[0]?.[0] as {
      beforeSend?: (payload: object) => object;
    };
    const beforeSend = config.beforeSend;

    expect(beforeSend?.({ functions: [] }), "依存を足す").toEqual({
      functions: [],
      dependencies: [{ name: "valibot", calls: 0, functionsCalled: 0 }],
    });

    vi.clearAllMocks();
    const without = await freshTelemetry();
    without.prepareTelemetry(SENDING);
    expect(fallow.createCloudflareBeacon.mock.calls[0]?.[0], "口を足さない").not.toHaveProperty(
      "beforeSend",
    );
  });

  it("fetch の終わりに数え、ルートは最初と、前から 15 秒より後にだけ送る", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const telemetry = await freshTelemetry();
    const wrapped = telemetry.withCoverage(handlersThat(false).handlers);
    const first = contextOf();

    await wrapped.fetch(new Request("https://worker.example/a"), SENDING, first);
    now.mockReturnValue(1_015_000);
    await wrapped.fetch(new Request("https://worker.example/a"), SENDING, contextOf());
    now.mockReturnValue(1_015_001);
    await wrapped.fetch(new Request("https://worker.example/a"), SENDING, contextOf());

    expect(fallow.beacon.recordRequest, "呼び出しごとに数える").toHaveBeenCalledTimes(3);
    expect(fallow.beacon.recordRequest, "ctx を渡す").toHaveBeenCalledWith(first);
    expect(fallow.routes.flush, "最初と 15 秒より後だけ送る").toHaveBeenCalledTimes(2);
    expect(first.waitUntil, "送りを ctx に待たせる").toHaveBeenCalled();
  });

  it("fetch が投げたら、方法と道を付けて数え、同じ誤りを投げ直す", async () => {
    const telemetry = await freshTelemetry();
    const { failure, handlers } = handlersThat(true);
    const wrapped = telemetry.withCoverage(handlers);

    await expect(
      wrapped.fetch(new Request("https://worker.example/signal?x=1"), SENDING, contextOf()),
      "同じ誤りを投げ直す",
    ).rejects.toBe(failure);

    expect(fallow.captureRequestError, "方法と道で数える").toHaveBeenCalledWith(failure, {
      route: "GET /signal",
    });
    expect(fallow.beacon.recordRequest, "失敗しても数える").toHaveBeenCalledTimes(1);
  });

  it("Cron・キューは、終わるたびにカバレッジとルートを送り、投げた誤りを受け手の名で数える", async () => {
    const telemetry = await freshTelemetry();
    const { failure, handlers } = handlersThat(true);
    const wrapped = telemetry.withCoverage(handlers);
    const ctx = contextOf();

    await expect(wrapped.scheduled(controllerOf(), SENDING, ctx), "Cron").rejects.toBe(failure);
    await expect(wrapped.queue(BATCH, SENDING), "キュー（ctx 無し）").rejects.toBe(failure);

    expect(fallow.captureRequestError.mock.calls, "受け手の名で数える").toEqual([
      [failure, { route: "scheduled" }],
      [failure, { route: "queue" }],
    ]);
    expect(fallow.beacon.flush.mock.calls, "終わるたびにカバレッジを送る").toEqual([
      [ctx],
      [undefined],
    ]);
    expect(fallow.routes.flush, "間を空けずにルートも送る").toHaveBeenCalledTimes(2);
    expect(ctx.waitUntil, "ctx があれば送りを待たせる").toHaveBeenCalled();
  });

  it("受け止めた誤りとルートを、作った beacon に渡す", async () => {
    const telemetry = await freshTelemetry();
    const error = new Error("受け止めた");
    telemetry.prepareTelemetry(SENDING);

    telemetry.reportCaughtError(error, "alarm");
    telemetry.trackRoute("/signal", "POST", 401);

    expect(fallow.captureError, "受け止めた所の名で数える").toHaveBeenCalledWith(error, {
      route: "alarm",
    });
    expect(fallow.routes.trackRoute, "道・方法・状態を渡す").toHaveBeenCalledWith(
      "/signal",
      "POST",
      401,
    );
  });
});
