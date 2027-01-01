import { overThreshold, usageDay } from "./sql-usage.ts";

/** 応答の meta.size_after。無い・大きさと読めないときは null */
export const parseD1Size = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

/** 上限の 10 GB。小さいほうの数え方（1,000 の累乗）にして、早めに気付く側に倒す */
const LIMIT_BYTES = 10_000_000_000;
const ALERT_RATIO = 0.7;
/** 毎時の読み取りの遅れを知らせる線（console/src/lib/status-words.ts の STALE_MS）と同じ */
const STALE_MS = 2.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 曜日による偏りをならせる、いちばん短い期間 */
const PACE_DAYS = 7;
const MIN_ROWS = 3;

/** その日（UTC）の最後に読めた大きさ（バイト） */
export type D1SizeRow = { size: number; readAt: number };

type Reading = { size: number; ratio: number; read_at: number };

/** short: 履歴が足りない。flat: 増えていない */
type Forecast =
  | { kind: "short" }
  | { kind: "flat" }
  | { kind: "growing"; bytes_per_day: number; full_at: number };

/**
 * unread: 今の大きさを読めていない。最後に読めた値は、今の値と取り違えないように `last` に分ける（1 度も読めていなければ null）
 */
type D1SizeView = { limit: number; high: boolean } & (
  | ({ kind: "read"; forecast: Forecast } & Reading)
  | { kind: "unread"; last: Reading | null }
);

function forecastOf(rows: readonly D1SizeRow[], now: number): Forecast {
  const since = usageDay(now - (PACE_DAYS - 1) * DAY_MS);
  const recent = rows.filter((row) => usageDay(row.readAt) >= since);
  const first = recent[0];
  const last = recent.at(-1);
  if (first === undefined || last === undefined || recent.length < MIN_ROWS) {
    return { kind: "short" };
  }
  const grown = last.size - first.size;
  if (grown <= 0) return { kind: "flat" };
  const perMs = grown / (last.readAt - first.readAt);
  const left = Math.max(0, LIMIT_BYTES - last.size);
  return {
    kind: "growing",
    bytes_per_day: Math.round(perMs * DAY_MS),
    full_at: Math.round(last.readAt + left / perMs),
  };
}

/** rows は 1 日 1 行で、順は問わない */
export function d1SizeView(rows: readonly D1SizeRow[], now: number): D1SizeView {
  const sorted = rows.toSorted((a, b) => a.readAt - b.readAt);
  const last = sorted.at(-1);
  if (last === undefined) return { limit: LIMIT_BYTES, high: false, kind: "unread", last: null };
  const ratio = last.size / LIMIT_BYTES;
  const reading = { size: last.size, ratio, read_at: last.readAt };
  // 満杯になると大きさの行も書けなくなるので、読めていなくても、最後の値が超えていれば目立たせる
  const view = { limit: LIMIT_BYTES, high: overThreshold(ratio, ALERT_RATIO) };
  if (now - last.readAt > STALE_MS) return { ...view, kind: "unread", last: reading };
  return { ...view, kind: "read", ...reading, forecast: forecastOf(sorted, now) };
}
