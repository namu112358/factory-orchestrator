/** 期間ごとの自動化の成績の、期間の切り方とまとめ方（docs/design/console.md の「自動化の成績」） */
import * as v from "valibot";

const HOUR_MS = 60 * 60 * 1000;
const PARTS = 12;

/** 道の値は文字列なので、`6.0`・`06` のような別の書き方も断る */
const hoursSchema = v.pipe(v.picklist(["6", "24", "168"]), v.transform(Number));

export function parseHours(asked: string | null): number | null {
  const read = v.safeParse(hoursSchema, asked);
  return read.success ? read.output : null;
}

/** 前の期間の頭から end の手前までを、step ごとに分ける。頭から PARTS 個が前の期間、残りが今の期間 */
export type Span = { start: number; step: number; end: number };

/** 端の記録を片方の期間だけに数えるために、2 つの期間を 1 つの刻みで続けて切る（どの区切りも、頭を含み、終わりを含まない） */
export function spanOf(hours: number, now: number): Span {
  const length = hours * HOUR_MS;
  return { start: now - 2 * length, step: length / PARTS, end: now };
}

export type FiredPart = { part: number; fired: number };
export type MergedPart = { part: number; merged: number; auto: number; unattended: number };

/** rate は、分母が 0 なら null（0% と読ませない） */
type Ratio = { rate: number | null; count: number; total: number };

const ratio = (count: number, total: number): Ratio => ({
  rate: total === 0 ? null : count / total,
  count,
  total,
});

const sum = (values: readonly number[]): number => values.reduce((all, n) => all + n, 0);

/** 記録の無い区切りは行が無いので、0 で埋める */
function split<Row extends { part: number }>(rows: readonly Row[], valueOf: (row: Row) => number) {
  const values = Array.from({ length: 2 * PARTS }, () => 0);
  for (const row of rows) values[row.part] = valueOf(row);
  const trend = values.slice(PARTS);
  return { current: sum(trend), previous: sum(values.slice(0, PARTS)), trend };
}

export function activityOf(fired: readonly FiredPart[], merged: readonly MergedPart[]) {
  const total = split(merged, (row) => row.merged);
  const auto = split(merged, (row) => row.auto);
  const unattended = split(merged, (row) => row.unattended);
  const rates = (of: { current: number; previous: number }) => ({
    current: ratio(of.current, total.current),
    previous: ratio(of.previous, total.previous),
  });
  return {
    fires: split(fired, (row) => row.fired),
    auto_merges: auto,
    auto_merge_rate: rates(auto),
    unattended_rate: rates(unattended),
  };
}
