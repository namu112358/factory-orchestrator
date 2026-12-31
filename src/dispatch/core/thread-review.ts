import { jstDay, jstDayStart } from "../../flow/core/jst-day.ts";

/** 1970-01-01 は木曜 */
const MONDAY_OFFSET = 3;

/** 前の週（日本時間の月曜の 0 時から 7 日）の、始まりと終わり */
export function lastWeek(now: number): { from: number; until: number } {
  const today = jstDay(now);
  const monday = today - ((today + MONDAY_OFFSET) % 7);
  return { from: jstDayStart(monday - 7), until: jstDayStart(monday) };
}
