/**
 * Fallow Cloud へ実行時のデータを送る（docs/runbooks/fallow.md）。カバレッジ（配る前に付けた Istanbul の計数）・
 * 誤り・ルートごとの呼び出しの数・関数ごとの時間。
 * 送るかは src/telemetry/core/coverage.ts が決める。送れなくても呼び出しの結果は変えない（beacon は投げない）。
 */
import { type CloudflareBeacon, createCloudflareBeacon } from "@fallow-cli/beacon/cloudflare";
import { captureError, captureRequestError, withErrorCapture } from "@fallow-cli/beacon/errors";
import { withErrorBreakdown } from "@fallow-cli/beacon/errors-breakdown";
import { createRouteUsage, type RouteUsage } from "@fallow-cli/beacon/routes";
import { withWallTime } from "@fallow-cli/beacon/wall-time";

import { coverageConfigOf, type CoverageVars, routeFlushDue } from "./core/coverage.ts";

type Waiter = { waitUntil(promise: Promise<unknown>): void };

/** 鍵と SHA は任意なので、生成した Env の型には無い */
type CoverageEnv = Env & { [K in keyof CoverageVars]?: string };

type Telemetry = { beacon: CloudflareBeacon; routes: RouteUsage; routesSentAt: number | null };

/**
 * isolate に 1 つ。Worker の呼び出しと指揮（Durable Object）が同じ isolate で動いても、同じ計数の差分を 2 度送らない。
 * まだ決めていなければ undefined、送らないと決めたら null
 */
let telemetry: Telemetry | null | undefined;

function telemetryOf(env: CoverageEnv): Telemetry | null {
  if (telemetry === undefined) {
    const config = coverageConfigOf(env, "__coverage__" in globalThis);
    if (config === null) {
      telemetry = null;
    } else {
      // Workers にはタイマーで送り続ける場が無いので、ルートの数は呼び出しの終わりに自分で送る（flushIntervalMs: 0）
      const routes = createRouteUsage({ ...config, flushIntervalMs: 0 });
      routes.start();
      telemetry = {
        // 内訳（withErrorBreakdown）は誤りの集め手が読むので、withErrorCapture の内側に置く
        beacon: createCloudflareBeacon(withWallTime(withErrorCapture(withErrorBreakdown(config)))),
        routes,
        routesSentAt: null,
      };
    }
  }
  return telemetry;
}

function flushRoutes(active: Telemetry, ctx: Waiter | undefined, now: number): void {
  active.routesSentAt = now;
  const sent = active.routes.flush();
  if (ctx) ctx.waitUntil(sent);
}

/** 呼び出しの終わりに数える。送るのは isolate の最初と、前に送ってから 15 秒より後（beacon の既定） */
export function recordCoverage(env: CoverageEnv, ctx: Waiter | undefined): void {
  telemetryOf(env)?.beacon.recordRequest(ctx);
}

/**
 * 受け止めて続けた誤り（投げ直さず、ログに残して先へ進むもの）を数える。
 * entry は入り口の名前（`scheduled`・`alarm` など）。送らない Worker では何もしない
 */
export function recordError(env: CoverageEnv, error: unknown, entry: string): void {
  if (telemetryOf(env) !== null) captureError(error, { route: entry });
}

/** 入り口から投げられた誤り（Cloudflare が失敗として扱う）を数える。誤りはそのまま投げ直す */
function recordThrown(error: unknown, entry: string | null): void {
  captureRequestError(error, entry === null ? {} : { route: entry });
}

/** Cron・キューは呼ばれる間が空くので、終わるたびに送る */
function flushAll(env: CoverageEnv, ctx: Waiter | undefined): void {
  const active = telemetryOf(env);
  if (active === null) return;
  void active.beacon.flush(ctx);
  flushRoutes(active, ctx, Date.now());
}

type Handlers = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: Env, ctx?: ExecutionContext): Promise<void>;
  queue(batch: MessageBatch, env: Env, ctx?: ExecutionContext): Promise<void>;
};

/** 受けるルート（道と方法が合ったもの）の道。合わなければ null（404・405 は数えない） */
type RouteOf = (request: Request) => string | null;

/**
 * Worker の入り口の 3 つの受け手を、終わった後（失敗も）に数える形で包む。
 * 誤りを集める口は、受け手の前に開く（isolate の最初の呼び出しの誤りを落とさないため）
 */
export function withCoverage<H extends Handlers>(handler: H, routeOf: RouteOf): H {
  return {
    ...handler,
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const active = telemetryOf(env);
      const route = active === null ? null : routeOf(request);
      let status = 500;
      try {
        const response = await handler.fetch(request, env, ctx);
        status = response.status;
        return response;
      } catch (error) {
        recordThrown(error, route === null ? null : `${request.method} ${route}`);
        throw error;
      } finally {
        if (active !== null) {
          active.routes.trackRoute(route, request.method, status);
          const now = Date.now();
          if (routeFlushDue(now, active.routesSentAt)) flushRoutes(active, ctx, now);
          active.beacon.recordRequest(ctx);
        }
      }
    },
    async scheduled(controller: ScheduledController, env: Env, ctx?: ExecutionContext) {
      telemetryOf(env);
      try {
        await handler.scheduled(controller, env, ctx);
      } catch (error) {
        recordThrown(error, "scheduled");
        throw error;
      } finally {
        flushAll(env, ctx);
      }
    },
    async queue(batch: MessageBatch, env: Env, ctx?: ExecutionContext) {
      telemetryOf(env);
      try {
        await handler.queue(batch, env, ctx);
      } catch (error) {
        recordThrown(error, "queue");
        throw error;
      } finally {
        flushAll(env, ctx);
      }
    },
  };
}
