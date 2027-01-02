/**
 * D1 が戻った後の書き戻しのペース。1 時間（時刻の時間帯）にオーケストレーターが D1 に書く行の数に上限を置き、
 * 溜めた送り待ち（outbox）を、月の込みの枠を一度に使わないよう、時間をかけて書く。
 * 行は D1 に送る文の数で数える（影の記録も数える。索引の分は数えない）。
 */
import { limitOf } from "../../flow/core/limits.ts";

export const HOUR_MS = 3_600_000;

/** 1 時間にオーケストレーターが D1 に書く行の既定の上限（値の決め方は docs/design/director.md の「書き戻しのペース」） */
export const DEFAULT_D1_WRITE_ROWS_PER_HOUR = limitOf("d1-rows-per-hour");

/** 任意。秘密でない */
export type D1PaceVars = { D1_WRITE_ROWS_PER_HOUR?: string };

export function d1WriteRowsPerHour(vars: D1PaceVars): number {
  const v = (vars.D1_WRITE_ROWS_PER_HOUR ?? "").trim();
  if (!/^\d+$/u.test(v)) return DEFAULT_D1_WRITE_ROWS_PER_HOUR;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 1 ? n : DEFAULT_D1_WRITE_ROWS_PER_HOUR;
}

/** `d1_writes.hour` の値 */
export function hourOf(now: number): number {
  return Math.floor(now / HOUR_MS);
}

export function nextHourAt(now: number): number {
  return (hourOf(now) + 1) * HOUR_MS;
}

/** written は、この時間帯に書いた行の数 */
export function d1WriteAllowed(
  written: number,
  limit: number,
  rows: number,
  now: number,
): { ok: true } | { ok: false; nextAt: number } {
  return written + rows <= limit ? { ok: true } : { ok: false, nextAt: nextHourAt(now) };
}

/**
 * 送り待ちの先頭から、この時間帯に書いてよい記録の数。counts は先頭からの記録ごとの行の数。この時間帯にまだ何も書いていない
 * ときは、先頭の 1 つは上限より大きくても書く（1 つの記録は分けられないので、書けないまま止まらない）
 */
export function d1Take(
  written: number,
  limit: number,
  counts: readonly number[],
  now: number,
): { take: number; nextAt: number | null } {
  let take = 0;
  let rows = 0;
  for (const n of counts) {
    if (!d1WriteAllowed(written, limit, rows + n, now).ok) break;
    rows += n;
    take++;
  }
  if (take === 0 && counts.length > 0) {
    if (written === 0) return { take: 1, nextAt: null };
    return { take: 0, nextAt: nextHourAt(now) };
  }
  return { take, nextAt: null };
}

/**
 * 今のペースで送り待ちを書き終える見込みの時刻（`/state` の `d1.drainEndsAt`）。1 つの記録の行の数は、この時間帯の平均
 * （書いていなければ 1）とみなす
 */
export function d1DrainEndsAt(o: {
  pending: number;
  written: number;
  records: number;
  limit: number;
  now: number;
}): number | null {
  if (o.pending <= 0) return null;
  const perRecord = o.records > 0 && o.written > 0 ? o.written / o.records : 1;
  const need = o.pending * perRecord;
  const room = Math.max(0, o.limit - o.written);
  if (need <= room) return o.now;
  const hours = Math.ceil((need - room) / o.limit);
  return (hourOf(o.now) + hours) * HOUR_MS;
}
