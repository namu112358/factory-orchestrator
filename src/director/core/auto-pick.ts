import { jstDay, jstDayStart } from "../../flow/core/jst-day.ts";

/**
 * 自動のリファインメントで 1 日に拾う件数の数え方（上限は PlanSettings の autoPickPerDay）。1 日は日本時間の 0 時から
 * （夜の間に進んだ分を、持ち主が朝に 1 日分として見られるように）
 */
export const autoPickDay = (now: number): number => jstDay(now);

export const nextAutoPickDayAt = (now: number): number => jstDayStart(jstDay(now) + 1);
