import * as v from "valibot";

import { byCodeUnit } from "../../flow/core/order.ts";
import { intAtLeast, record } from "../../flow/core/schema.ts";
import { id, isoTime, nested, present, read, rows, text } from "./schema.ts";

const stampShape = record({
  updated_at: isoTime,
  labels: rows(nested({ name: text })),
  issue_dependencies_summary: v.optional(v.unknown()),
});

const dependenciesShape = record({ blocked_by: intAtLeast(0) });

const numberShape = record({ number: id, pull_request: v.optional(v.unknown()) });

/**
 * Issue の答え（1 件の答えでも、一覧の 1 行でもよい）から作る、変わったかを比べる印（更新の時刻・ラベル・開いた前提の数）。
 * 前提が閉じても更新の時刻は替わらないことがあるので、数も入れる。欄が欠けていれば null（比べられない）
 */
export function issueStamp(json: unknown): string | null {
  const r = read(stampShape, json);
  if (r === null) return null;
  const blocked = read(dependenciesShape, r.issue_dependencies_summary)?.blocked_by ?? null;
  const labels = r.labels.map((l) => l?.name ?? null).filter(present);
  const compared = [r.updated_at, labels.toSorted(byCodeUnit), blocked];
  return compared.includes(null) ? null : JSON.stringify(compared);
}

/** 更新の時刻は秒の単位。GitHub と Worker の時計のずれの分も足す */
const SAME_TIME_MS = 2_000;

/**
 * 台帳に控えてよい印。readAt: 読み始めた時刻。替わった直後に読んだ答えは、同じ秒のうちにもう一度替わっても印が同じになるので、
 * 控えない（null。次の毎時で読み直して控える）
 */
export function settledStamp(json: unknown, readAt: number): string | null {
  const updated = read(stampShape, json)?.updated_at ?? null;
  return updated === null || readAt - updated < SAME_TIME_MS ? null : issueStamp(json);
}

/** 開いている Issue の一覧から、台帳と比べるもの。stamps は [番号, 印]、pulls は一覧にある開いた PR */
type OpenList = { stamps: [issue: number, stamp: string | null][]; pulls: number[] };

/** net: 出来事を受けたのに、その後の見直しの記録が無い Issue（比べずに見直す） */
export type SweepList = OpenList & { net: readonly number[] };

export function openList(json: readonly unknown[]): OpenList {
  const list: OpenList = { stamps: [], pulls: [] };
  for (const row of json) {
    const r = read(numberShape, row);
    if (r === null || r.number === null) continue;
    if (r.pull_request === undefined) list.stamps.push([r.number, issueStamp(row)]);
    else list.pulls.push(r.number);
  }
  return list;
}
