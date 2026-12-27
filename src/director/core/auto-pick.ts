/**
 * 自動のリファインメントで 1 日に拾う件数の数え方（PLAN_AUTO_PICK_PER_DAY）。1 日は日本時間の 0 時から
 * （夜の間に進んだ分を、持ち主が朝に 1 日分として見られるように）
 */
const DAY_MS = 24 * 60 * 60_000;
const JST_MS = 9 * 60 * 60_000;

export const autoPickDay = (now: number): number => Math.floor((now + JST_MS) / DAY_MS);

export const nextAutoPickDayAt = (now: number): number => (autoPickDay(now) + 1) * DAY_MS - JST_MS;
