/**
 * Fallow Cloud へ実行時カバレッジ（配る前に付けた Istanbul の計数）・関数ごとの時間・誤り・ルートの数を送る（docs/runbooks/fallow.md）。
 * 送るかは src/telemetry/core/coverage.ts が決める。送れなくても呼び出しの結果は変えない（beacon は投げない）。
 */
import {
  type CloudflareBeacon,
  type CloudflareBeaconConfig,
  createCloudflareBeacon,
} from "@fallow-cli/beacon/cloudflare";
import { captureError, captureRequestError, withErrorCapture } from "@fallow-cli/beacon/errors";
import { withErrorBreakdown } from "@fallow-cli/beacon/errors-breakdown";
import { createRouteUsage, type RouteUsage } from "@fallow-cli/beacon/routes";
import { withWallTime } from "@fallow-cli/beacon/wall-time";

import {
  coverageConfigOf,
  type CoverageVars,
  loadedPackagesOf,
  shouldFlushRoutes,
} from "./core/coverage.ts";

type Waiter = { waitUntil(promise: Promise<unknown>): void };

/** 鍵と SHA は任意なので、生成した Env の型には無い */
type CoverageEnv = Env & { [K in keyof CoverageVars]?: string };

type Telemetry = { beacon: CloudflareBeacon; routes: RouteUsage };

/**
 * isolate に 1 つ。Worker の呼び出しとオーケストレーター（Durable Object）が同じ isolate で動いても、同じ計数の差分を 2 度送らない。
 * まだ決めていなければ undefined、送らないと決めたら null
 */
let telemetry: Telemetry | null | undefined;
let routesFlushedAt: number | null = null;

/**
 * 受け手を呼ぶ前に作る。誤りを集める口は withErrorCapture を呼ぶまで開かないので、呼び出しの終わりに作ると
 * isolate の最初の呼び出しの誤りを落とす
 */
export function prepareTelemetry(env: CoverageEnv): void {
  if (telemetry !== undefined) return;
  const config = coverageConfigOf(env, "__coverage__" in globalThis);
  if (config === null) {
    telemetry = null;
    return;
  }
  // Workers にはタイマーで送り続ける場が無いので、間は自分で決めて flush する
  const routes = createRouteUsage({ ...config, flushIntervalMs: 0 });
  routes.start();
  telemetry = {
    beacon: createCloudflareBeacon(
      withWallTime(withErrorCapture(withErrorBreakdown({ ...config, ...withLoadedPackages(env) }))),
    ),
    routes,
  };
}

/**
 * Workers 向けの beacon は依存を送らないので、束ねに入った npm パッケージを、送る前に足す（Node の Istanbul の集め手が
 * 読まれたモジュールから作るのと同じ形）。一覧が無ければ何も足さない
 */
function withLoadedPackages(env: CoverageEnv): Pick<CloudflareBeaconConfig, "beforeSend"> {
  const dependencies = loadedPackagesOf(env.BUNDLED_PACKAGES);
  if (dependencies === null) return {};
  return { beforeSend: (payload) => ({ ...payload, dependencies }) };
}

/** 受け止めて続ける誤りを数える（Cron とアラームだけ。docs/runbooks/fallow.md） */
export function reportCaughtError(error: unknown, route: string): void {
  if (telemetry) captureError(error, { route });
}

/** src/index.ts の ROUTES で道と方法が合った呼び出しだけを数える */
export function trackRoute(route: string, method: string, status: number): void {
  telemetry?.routes.trackRoute(route, method, status);
}

function flushRoutes(ctx: Waiter | undefined, force: boolean): void {
  if (!telemetry) return;
  const now = Date.now();
  if (!force && !shouldFlushRoutes(routesFlushedAt, now)) return;
  routesFlushedAt = now;
  const sent = telemetry.routes.flush();
  if (ctx) ctx.waitUntil(sent);
  else void sent;
}

/** 呼び出しの終わりに数える。送るのは isolate の最初と、前に送ってから 15 秒より後（beacon の既定） */
export function recordCoverage(env: CoverageEnv, ctx: Waiter | undefined): void {
  prepareTelemetry(env);
  telemetry?.beacon.recordRequest(ctx);
}

/** Cron・キューは呼ばれる間が空くので、終わるたびに送る */
function flushCoverage(env: CoverageEnv, ctx: Waiter | undefined): void {
  prepareTelemetry(env);
  void telemetry?.beacon.flush(ctx);
  flushRoutes(ctx, true);
}

type Handlers = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: Env, ctx?: ExecutionContext): Promise<void>;
  queue(batch: MessageBatch, env: Env, ctx?: ExecutionContext): Promise<void>;
};

/** 入り口から投げられた誤りを数えて、同じ誤りのまま投げ直す */
async function capturingThrown<T>(route: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (telemetry) captureRequestError(error, { route });
    throw error;
  }
}

/** Worker の入り口の 3 つの受け手を、受け手の前に beacon を作り、終わった後（失敗も）に数える形で包む */
export function withCoverage<H extends Handlers>(handler: H): H {
  return {
    ...handler,
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      prepareTelemetry(env);
      try {
        const route = `${request.method} ${new URL(request.url).pathname}`;
        return await capturingThrown(route, () => handler.fetch(request, env, ctx));
      } finally {
        recordCoverage(env, ctx);
        flushRoutes(ctx, false);
      }
    },
    async scheduled(controller: ScheduledController, env: Env, ctx?: ExecutionContext) {
      prepareTelemetry(env);
      try {
        await capturingThrown("scheduled", () => handler.scheduled(controller, env, ctx));
      } finally {
        flushCoverage(env, ctx);
      }
    },
    async queue(batch: MessageBatch, env: Env, ctx?: ExecutionContext) {
      prepareTelemetry(env);
      try {
        await capturingThrown("queue", () => handler.queue(batch, env, ctx));
      } finally {
        flushCoverage(env, ctx);
      }
    },
  };
}
