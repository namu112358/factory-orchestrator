import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import type { ParentReopenRequest } from "../../github/core/parent-issue.ts";
import { id, rows, text } from "../../github/core/schema.ts";

const childRow = record({
  number: id,
  /** PR の行は、この欄がある（値は問わない） */
  pull_request: v.optional(v.unknown()),
  parent_issue_url: text,
});

/**
 * 開いている Issue の一覧（`GET /repos/{owner}/{repo}/issues?state=open` のすべてのページの行）から、親を持つ子を拾い、
 * 親を開け直してよいかの確かめを親ごとに 1 つ作る（同じ親の子は、一覧で先に出た子にまとめる）。親が開いているかは、
 * 受け手が親を引いて確かめる
 */
export function parentReopenRequests(issues: readonly unknown[]): ParentReopenRequest[] {
  const byParent = new Map<string, number>();
  for (const row of v.parse(rows(childRow), issues)) {
    if (row === null || row.number === null || row.pull_request !== undefined) continue;
    if (row.parent_issue_url === null || byParent.has(row.parent_issue_url)) continue;
    byParent.set(row.parent_issue_url, row.number);
  }
  return [...byParent.values()].map((child) => ({ kind: "parent-issue-reopen", child }));
}
