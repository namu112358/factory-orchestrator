const DAY_MS = 24 * 60 * 60_000;
const JST_MS = 9 * 60 * 60_000;

/** 日本時間の 0 時で区切った、通しの日の番号 */
export const jstDay = (at: number): number => Math.floor((at + JST_MS) / DAY_MS);

export const jstDayStart = (day: number): number => day * DAY_MS - JST_MS;

/** 日本時間の `2026-12-31 09:30` */
export const jstMinute = (at: number): string =>
  new Date(at + JST_MS).toISOString().slice(0, 16).replace("T", " ");
