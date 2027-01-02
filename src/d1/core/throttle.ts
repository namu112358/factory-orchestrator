/**
 * オーケストレーターが 1 日の書き込みの上限に当たって止まらないための判定。
 * - 溜め置き（outbox）の行の数の上限: 上限に達したら、細かい記録（受け口が D1 に書けなかった記録 `kind: "d1"`）から先に溜めるのを止める。
 * - 絞り: 今日の書き込みの割合がしきい値を超えたら、UTC の日が替わるまで、溜め置きの細かい記録と数え（sql_usage_ops）を書かない。
 */
import * as v from "valibot";

import { limitOf } from "../../flow/core/limits.ts";
import { envValue, positiveNumberText } from "../../flow/core/schema.ts";
import { usageDay, usageRatio } from "./sql-usage.ts";

/** 溜め置きの上限の既定は、オーケストレーターの 1 日の書き込みの上限に対するこの割合 */
const OUTBOX_LIMIT_RATIO = limitOf("outbox-ratio") / 100;

/** 今日の書き込みの、上限に対する割合。毎時のまとめの alertRatio 0.8 より上にする */
export const THROTTLE_RATIO_DEFAULT = limitOf("throttle-ratio") / 100;

/** 上限・絞りで溜めるのを止めてよい記録の種類。番を変える記録はここに入れない */
const FINE_KINDS: ReadonlySet<string> = new Set(["d1"]);

export function isFineRecord(kind: string): boolean {
  return FINE_KINDS.has(kind);
}

const positiveIntText = v.pipe(positiveNumberText, v.integer());

/** 環境変数の文字列 */
export type ThrottleVars = {
  outboxLimit: string | undefined;
  throttleRatio: string | undefined;
};

export type ThrottleLimits = { outboxLimit: number; throttleRatio: number };

/** writtenLimit: オーケストレーターの 1 日の書き込みの上限（溜め置きの上限の既定はその OUTBOX_LIMIT_RATIO。最低 1 行） */
export function parseThrottle(
  vars: ThrottleVars,
  writtenLimit: number,
  names: { [K in keyof ThrottleVars]: string },
): { limits: ThrottleLimits; problems: string[] } {
  const problems: string[] = [];
  const outboxDefault = Math.max(1, Math.floor(writtenLimit * OUTBOX_LIMIT_RATIO));
  const read = (key: keyof ThrottleVars, fallback: number, integer: boolean): number => {
    const n = envValue(integer ? positiveIntText : positiveNumberText, vars[key]);
    if (n === null) problems.push(`${names[key]} が正の${integer ? "整数" : "数"}ではありません`);
    return n ?? fallback;
  };
  return {
    limits: {
      outboxLimit: read("outboxLimit", outboxDefault, true),
      throttleRatio: read("throttleRatio", THROTTLE_RATIO_DEFAULT, false),
    },
    problems,
  };
}

/** 番を変える記録は、上限・絞りに依らず積む。pending は見積もりでよい */
export function outboxAdmit(
  kind: string,
  pending: number,
  outboxLimit: number,
  throttled: boolean,
): "admit" | "throttled" | "over-limit" {
  if (!isFineRecord(kind)) return "admit";
  if (throttled) return "throttled";
  if (pending >= outboxLimit) return "over-limit";
  return "admit";
}

/** day: 絞りに入った UTC の日付のキー */
export type ThrottleState = { day: string; since: number };

/** 入った日のうちだけ（日が替われば戻る） */
export function isThrottled(state: ThrottleState | null, now: number): boolean {
  return state !== null && state.day === usageDay(now);
}

/**
 * 今日すでに絞っていれば、そのまま（数えを書かないので割合は増えない。日が替わるまで続ける）。
 * 割合がしきい値と等しいときは絞らない。前の日の絞りは戻す（null）
 */
export function nextThrottle(
  state: ThrottleState | null,
  input: { now: number; written: number; writtenLimit: number; throttleRatio: number },
): ThrottleState | null {
  if (isThrottled(state, input.now)) return state;
  const ratio = usageRatio(input.written, input.writtenLimit);
  if (ratio !== null && ratio > input.throttleRatio) {
    return { day: usageDay(input.now), since: input.now };
  }
  return null;
}
