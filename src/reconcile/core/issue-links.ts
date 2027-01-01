import * as v from "valibot";

import type { SnapshotIssue } from "../../flow/core/issue-snapshot.ts";
import { intAtLeast, record } from "../../flow/core/schema.ts";
import { isOwnUrl } from "../../github/core/dependencies-event.ts";
import { id, nested, orNull, present, rows, text } from "../../github/core/schema.ts";

const count = orNull(intAtLeast(0));

const linkRow = record({
  number: id,
  /** PR の行は、この欄がある（値は問わない） */
  pull_request: v.optional(v.unknown()),
  parent_issue_url: text,
  sub_issues_summary: nested({ total: count, completed: count }),
  /** blocked_by は開いている前提だけの数（閉じたものも数えるのは total_blocked_by） */
  issue_dependencies_summary: nested({ blocked_by: count }),
});
type LinkRow = v.InferOutput<typeof linkRow>;

/** 控えに入れる親子と前提 */
export type IssueLinks = Pick<SnapshotIssue, "issue" | "parent" | "children" | "blockers">;

const PARENT = /^(?<repository>.+)\/issues\/(?<issue>[1-9]\d*)$/u;

/** 別のリポジトリの親は、番号だけで結ぶと取り違えるので、無いものとする */
function parentOf({ parent_issue_url: url }: LinkRow, repository: string): number | null {
  const found = PARENT.exec(url ?? "")?.groups;
  const own = { id: null, full_name: repository };
  return found !== undefined && isOwnUrl(found["repository"] ?? null, own)
    ? Number(found["issue"])
    : null;
}

function childrenOf({ sub_issues_summary: { total, completed } }: LinkRow) {
  return total === null || completed === null ? null : { total, completed };
}

/** 一覧には前提の番号が無いので、1 件以上なら、番号はまだ分からない（null）とする */
function blockersOf({ issue_dependencies_summary: { blocked_by: open } }: LinkRow) {
  return open === null ? null : { count: open, issues: open === 0 ? [] : null };
}

/** 開いている Issue の一覧（`GET /repos/{owner}/{repo}/issues?state=open` のすべてのページの行）から読む */
export function issueLinks(issues: readonly unknown[], repository: string): IssueLinks[] {
  return v
    .parse(rows(linkRow), issues)
    .filter(present)
    .flatMap((row): IssueLinks[] => {
      if (row.number === null || row.pull_request !== undefined) return [];
      return [
        {
          issue: row.number,
          parent: parentOf(row, repository),
          children: childrenOf(row),
          blockers: blockersOf(row),
        },
      ];
    });
}
