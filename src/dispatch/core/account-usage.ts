import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";

const HOUR_MS = 60 * 60_000;

/** 枠の名前（Claude Code の rate_limit_info.unifiedWindows のまま）と長さ */
const WINDOW_MS = { five_hour: 5 * HOUR_MS, seven_day: 7 * 24 * HOUR_MS };

type WindowName = keyof typeof WINDOW_MS;

const WINDOW_NAMES = ["five_hour", "seven_day"] as const satisfies readonly WindowName[];

/** 時計のずれのための余り（測った値ではない） */
const CLOCK_SLACK_MS = HOUR_MS;

/** resetsAt: UNIX 時刻の秒 */
const WindowSchema = record({
  utilization: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  resetsAt: positiveInt,
});

const UsageInputSchema = record({
  issue: positiveInt,
  run: positiveInt,
  windows: v.optional(v.unknown()),
});

type UsageInput = v.InferOutput<typeof UsageInputSchema>;

/** windows の形はここでは見ない（合わない枠だけを usagesOf が捨てる） */
export function parseUsageInput(input: unknown): UsageInput | null {
  const parsed = v.safeParse(UsageInputSchema, input);
  return parsed.success ? parsed.output : null;
}

/** resetsAt: UNIX 時刻のミリ秒 */
export type WindowUsage = { window: WindowName; utilization: number; resetsAt: number };

/**
 * 過ぎた戻る時刻は、もう今の枠の値ではないので捨てる。枠の長さより先の時刻を捨てるのは、ミリ秒で送られた値を取り違えないため
 */
function usageOf(window: WindowName, raw: unknown, now: number): WindowUsage[] {
  const parsed = v.safeParse(WindowSchema, raw);
  if (!parsed.success) return [];
  const { utilization } = parsed.output;
  const resetsAt = parsed.output.resetsAt * 1000;
  const fits = resetsAt > now && resetsAt <= now + WINDOW_MS[window] + CLOCK_SLACK_MS;
  return fits ? [{ window, utilization, resetsAt }] : [];
}

/** 正しい枠だけ。知らない枠と項目は読まない */
export function usagesOf(windows: unknown, now: number): WindowUsage[] {
  const parsed = v.safeParse(
    record({ five_hour: v.optional(v.unknown()), seven_day: v.optional(v.unknown()) }),
    windows,
  );
  if (!parsed.success) return [];
  return WINDOW_NAMES.flatMap((name) => usageOf(name, parsed.output[name], now));
}
