/**
 * 指揮が 1 日の書き込みの上限に当たって止まらないための判定（Issue #321）。
 * - 溜め置き（outbox）の行の数の上限: 上限に達したら、細かい記録（受け口が D1 に書けなかった記録 `kind: "d1"`）から先に溜めるのを止める。
 * - 絞り: 今日の書き込みの割合がしきい値を超えたら、UTC の日が替わるまで、溜め置きの細かい記録と数え（sql_usage_ops）を書かない。
 * GitHub も Cloudflare も読まず、時刻は引数で受ける。
 */
import { usageDay, usageRatio } from "./sql-usage.ts";

/** 溜め置きの上限の既定は、指揮の 1 日の書き込みの上限に対するこの割合 */
export const OUTBOX_LIMIT_RATIO = 0.1;

/** 絞りに入るしきい値の既定（今日の書き込みの、上限に対する割合。毎時のまとめの alertRatio 0.8 より上） */
export const THROTTLE_RATIO_DEFAULT = 0.9;

/** 細かい記録（上限・絞りで溜めるのを止めてよい記録）の種類。番を変える記録はここに入れない */
const FINE_KINDS: ReadonlySet<string> = new Set(["d1"]);

/** 溜めるのを止めてよい細かい記録か */
export function isFineRecord(kind: string): boolean {
  return FINE_KINDS.has(kind);
}

/** 溜め置きの設定（環境変数の文字列。無ければ undefined） */
export type ThrottleVars = {
  outboxLimit: string | undefined;
  throttleRatio: string | undefined;
};

/** 溜め置きの行の数の上限と、絞りに入るしきい値 */
export type ThrottleLimits = { outboxLimit: number; throttleRatio: number };

/**
 * 設定を読む。writtenLimit: 指揮の 1 日の書き込みの上限（溜め置きの上限の既定はその OUTBOX_LIMIT_RATIO。最低 1 行）。
 * 溜め置きの上限は正の整数・しきい値は正の数。合わない値は既定を使い、problems に名前を出す（無いときは出さない）
 */
export function parseThrottle(
  vars: ThrottleVars,
  writtenLimit: number,
  names: { [K in keyof ThrottleVars]: string },
): { limits: ThrottleLimits; problems: string[] } {
  const problems: string[] = [];
  const outboxDefault = Math.max(1, Math.floor(writtenLimit * OUTBOX_LIMIT_RATIO));
  const read = (key: keyof ThrottleVars, fallback: number, integer: boolean): number => {
    const raw = vars[key];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n > 0 && (!integer || Number.isInteger(n))) return n;
    problems.push(`${names[key]} が正の${integer ? "整数" : "数"}ではありません`);
    return fallback;
  };
  return {
    limits: {
      outboxLimit: read("outboxLimit", outboxDefault, true),
      throttleRatio: read("throttleRatio", THROTTLE_RATIO_DEFAULT, false),
    },
    problems,
  };
}

/**
 * その記録を溜め置きに積むか。番を変える記録は、上限・絞りに依らず積む。
 * 細かい記録は、絞っている間と、溜め置きの行（pending。見積もりでよい）が上限に達しているときは積まない（理由を返す）
 */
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

/** 絞りの状態。day: 絞りに入った UTC の日付のキー・since: 入った時刻 */
export type ThrottleState = { day: string; since: number };

/** 今、絞っているか（入った日のうちだけ。日が替われば戻る） */
export function isThrottled(state: ThrottleState | null, now: number): boolean {
  return state !== null && state.day === usageDay(now);
}

/**
 * 次の絞りの状態。今日すでに絞っていれば、そのまま（数えを書かないので割合は増えない。日が替わるまで続ける）。
 * そうでなければ、今日の書き込みの行（written）の上限（writtenLimit）に対する割合がしきい値を**超えた**ら、今から絞る。
 * 前の日の絞りは戻す（null）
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
