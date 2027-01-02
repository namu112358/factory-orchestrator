import * as v from "valibot";

import { limitMs, limitOf } from "../../flow/core/limits.ts";
import { record } from "../../flow/core/schema.ts";
import { id, nested, present, rows, text } from "../../github/core/schema.ts";

/** GitHub の API から読んだ素の値 */
export type IssueView = { issue: number; labels: string[] };

const issueRow = record({
  number: id,
  /** PR の行は、この欄がある（値は問わない） */
  pull_request: v.optional(v.unknown()),
  labels: rows(nested({ name: text })),
});

/**
 * `GET /repos/{owner}/{repo}/issues?state=open` の答え。PR（`pull_request` を持つ行）と、形の合わない行は捨てる。
 * ラベルの名前だけを読む（本文・題は読まない）。
 */
export function parseIssues(json: unknown): IssueView[] {
  return v.parse(rows(issueRow), json).flatMap((r): IssueView[] => {
    if (r === null || r.number === null || r.pull_request !== undefined) return [];
    return [{ issue: r.number, labels: r.labels.map((l) => l?.name ?? null).filter(present) }];
  });
}

const numbered = record({ number: id });

/** まだ seen に無い番号の行だけを返し、その番号を seen に足す。番号を読めない行は捨てる */
export function unseenRows(json: readonly unknown[], seen: Set<number>): unknown[] {
  return json.filter((row) => {
    const read = v.safeParse(numbered, row);
    const number = read.success ? read.output.number : null;
    if (number === null || seen.has(number)) return false;
    seen.add(number);
    return true;
  });
}

/** 網（出来事があったのに見直しの記録が無い Issue）から、1 回の突き合わせで足す数の上限 */
export const NET_LIMIT = limitOf("net-per-sweep");

export const NET_WINDOW_MS = limitMs("net-window");

/** deferred: 上限で次の回へ回した数 */
type SweepWithNet = { issues: number[]; added: number; deferred: number };

/**
 * net は古い出来事の順。重なりと 1 未満の番号は捨てる。網から足すのは、swept に無いものを前から limit 件まで
 */
export function withNet(
  swept: readonly number[],
  net: readonly number[],
  limit: number = NET_LIMIT,
): SweepWithNet {
  const issues = [...new Set(swept.filter((n) => Number.isSafeInteger(n) && n > 0))];
  const seen = new Set(issues);
  const extra: number[] = [];
  for (const n of net) {
    if (!Number.isSafeInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    extra.push(n);
  }
  const cap = Math.max(0, Math.floor(limit));
  const added = extra.slice(0, cap);
  return {
    issues: [...issues, ...added],
    added: added.length,
    deferred: extra.length - added.length,
  };
}
