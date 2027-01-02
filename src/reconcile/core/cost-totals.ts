import { DAY_MS, utcDayStart } from "../../d1/core/d1-writes.ts";

/** 合計に入れずに、1 件ずつ残しておく日数（持ち主が決めた。docs/design/records.md の「利用記録の合計」） */
const KEEP_DAYS = 30;

/**
 * 境目（until）を次にどこへ進めるか。1 回に、受けた日の 1 日分まで。進める所が無ければ null。
 * from: 次に入れる記録を探し始める時刻（記録が 1 件も無ければ null）
 */
export function nextTotalsUntil(until: number, from: number | null, now: number): number | null {
  const limit = utcDayStart(now) - KEEP_DAYS * DAY_MS;
  if (until >= limit) return null;
  return from === null ? limit : Math.min(utcDayStart(from) + DAY_MS, limit);
}
