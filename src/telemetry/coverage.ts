/**
 * Fallow Cloud へ実行時カバレッジ（配る前に付けた Istanbul の計数）を送る（docs/runbooks/fallow.md）。
 * 送るかは src/telemetry/core/coverage.ts が決める。送れなくても呼び出しの結果は変えない（beacon は投げない）。
 */
import { type CloudflareBeacon, createCloudflareBeacon } from "@fallow-cli/beacon/cloudflare";

import { coverageConfigOf, type CoverageVars } from "./core/coverage.ts";

type Waiter = { waitUntil(promise: Promise<unknown>): void };

/** 鍵と SHA は任意なので、生成した Env の型には無い */
type CoverageEnv = Env & { [K in keyof CoverageVars]?: string };

/**
 * isolate に 1 つ。Worker の呼び出しと指揮（Durable Object）が同じ isolate で動いても、同じ計数の差分を 2 度送らない。
 * まだ決めていなければ undefined、送らないと決めたら null
 */
let beacon: CloudflareBeacon | null | undefined;

function beaconOf(env: CoverageEnv): CloudflareBeacon | null {
  if (beacon === undefined) {
    const config = coverageConfigOf(env, "__coverage__" in globalThis);
    beacon = config === null ? null : createCloudflareBeacon(config);
  }
  return beacon;
}

/** 呼び出しの終わりに数える。送るのは isolate の最初と、前に送ってから 15 秒より後（beacon の既定） */
export function recordCoverage(env: CoverageEnv, ctx: Waiter | undefined): void {
  beaconOf(env)?.recordRequest(ctx);
}

/** Cron・キューは呼ばれる間が空くので、終わるたびに送る */
function flushCoverage(env: CoverageEnv, ctx: Waiter | undefined): void {
  void beaconOf(env)?.flush(ctx);
}

type Handlers = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
  scheduled(controller: ScheduledController, env: Env, ctx?: ExecutionContext): Promise<void>;
  queue(batch: MessageBatch, env: Env, ctx?: ExecutionContext): Promise<void>;
};

/** Worker の入り口の 3 つの受け手を、終わった後（失敗も）に数える形で包む */
export function withCoverage<H extends Handlers>(handler: H): H {
  return {
    ...handler,
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      try {
        return await handler.fetch(request, env, ctx);
      } finally {
        recordCoverage(env, ctx);
      }
    },
    async scheduled(controller: ScheduledController, env: Env, ctx?: ExecutionContext) {
      try {
        await handler.scheduled(controller, env, ctx);
      } finally {
        flushCoverage(env, ctx);
      }
    },
    async queue(batch: MessageBatch, env: Env, ctx?: ExecutionContext) {
      try {
        await handler.queue(batch, env, ctx);
      } finally {
        flushCoverage(env, ctx);
      }
    },
  };
}
