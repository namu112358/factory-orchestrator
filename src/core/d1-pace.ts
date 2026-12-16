/**
 * D1 が戻った後の書き戻しのペース（Issue #284）。1 時間（時刻の時間帯）に指揮が D1 に書く行の数に上限を置き、
 * 溜めた送り待ち（outbox）を、戻った日の 1 日の上限を使い切らないよう、時間をかけて書く。
 * 行は D1 に送る文の数で数える（影の記録も数える。索引の分は数えない）。時刻は引数で受ける。
 */

export const HOUR_MS = 3_600_000;

/** 1 時間に指揮が D1 に書く行の既定の上限（無料の枠の 1 日 10 万行の 5%） */
export const DEFAULT_D1_WRITE_ROWS_PER_HOUR = 5_000;

/** ペースの設定（任意。秘密でない） */
export type D1PaceVars = { D1_WRITE_ROWS_PER_HOUR?: string };

/** 1 時間に書く行の上限を読む。数でない・1 未満の値は既定 */
export function d1WriteRowsPerHour(vars: D1PaceVars): number {
  const v = (vars.D1_WRITE_ROWS_PER_HOUR ?? "").trim();
  if (!/^\d+$/.test(v)) return DEFAULT_D1_WRITE_ROWS_PER_HOUR;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 1 ? n : DEFAULT_D1_WRITE_ROWS_PER_HOUR;
}

/** 時刻の時間帯（`d1_writes.hour`） */
export function hourOf(now: number): number {
  return Math.floor(now / HOUR_MS);
}

/** 次の時間帯の始まり */
export function nextHourAt(now: number): number {
  return (hourOf(now) + 1) * HOUR_MS;
}

/**
 * 次の batch を書いてよいか。written: この時間帯に書いた行の数・limit: 上限・rows: 次の batch の行の数。
 * 上限を超えるなら書かず、次に書ける時刻（次の時間帯の始まり）を返す
 */
export function d1WriteAllowed(
  written: number,
  limit: number,
  rows: number,
  now: number,
): { ok: true } | { ok: false; nextAt: number } {
  return written + rows <= limit ? { ok: true } : { ok: false, nextAt: nextHourAt(now) };
}

/**
 * 送り待ちの先頭から、この時間帯に書いてよい記録の数（take）。counts: 先頭からの記録ごとの行の数。
 * 1 つも書けなければ、次に書ける時刻（nextAt）を返す。ただし、この時間帯にまだ何も書いていないときは、先頭の 1 つは
 * 上限より大きくても書く（1 つの記録は分けられないので、書けないまま止まらない）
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
 * 今のペースで送り待ちを書き終える見込みの時刻（`/state` の `d1.drainEndsAt`）。送り待ちが空なら null。
 * 1 つの記録の行の数は、この時間帯に書いた行の数 ÷ 書いた記録の数（書いていなければ 1）とみなす。
 * この時間帯の残りの枠に収まれば今。収まらなければ、残りを 1 時間ごとの上限で割り付け、最後の分を書く時間帯の始まり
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
