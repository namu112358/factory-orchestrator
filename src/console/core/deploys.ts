const DAY_MS = 24 * 60 * 60_000;
const JST_MS = 9 * 60 * 60_000;

/** 日の区切りは日本時間の 0 時 */
export const dayStartAt = (at: number): number =>
  Math.floor((at + JST_MS) / DAY_MS) * DAY_MS - JST_MS;

type Deploy = { at: number; sha: string | null };

/** 配布を日ごとにまとめる（続けて配ると、間の数分では何も比べられない）。from・to は、その日の最初と最後の配布 */
export const deployDays = (deploys: readonly Deploy[]) =>
  [...Map.groupBy(deploys, ({ at }) => dayStartAt(at))].map(([start, day]) => {
    const times = day.map(({ at }) => at);
    return { start, from: Math.min(...times), to: Math.max(...times), deploys: day };
  });
