/**
 * 触るファイルの重なり（core/overlap.ts）を、指揮の台帳（plan_issues の touch・touch_sha・touch_live・blocked_by）につなぐ
 */
import type { Job } from "../flow/core/types.ts";
import type { ObservedTouch } from "../github/observe.ts";
import { blockersOf, touchRecord, touchReleased } from "./core/overlap.ts";
import { type IssueRow, liveTouches, parseList } from "./plan-store.ts";

type PlanSql = Pick<SqlStorage, "exec">;

export type OverlapHold = { held: (job: Job) => boolean; blockedBy: () => number[] };

/** 実装の起動を、重なりで待たせるか。estimate が null（見積もりが無い・関門が切）なら待たせない */
export function overlapHold(
  sql: PlanSql,
  issue: number,
  estimate: readonly string[] | null,
): OverlapHold {
  let blocked: number[] = [];
  return {
    held: (job) => {
      if (job !== "implement" || estimate === null) return false;
      blocked = blockersOf(issue, estimate, liveTouches(sql, issue));
      return blocked.length > 0;
    },
    blockedBy: () => blocked,
  };
}

/**
 * 見直した Issue の触るファイルと、動いているか・重なりで止めている Issue を覚える。動かなくなった・触るファイルが替わったら、
 * 重なりで止めている待ちの Issue に合図を送る（release）
 */
export function noteTouch(
  sql: PlanSql,
  release: (issue: number) => void,
  input: {
    issue: number;
    head: IssueRow;
    pull: { headSha: string } | null;
    touch: ObservedTouch | null;
    implementing: boolean;
    blockedBy: readonly number[];
  },
): void {
  const { issue, head, pull, touch, implementing, blockedBy } = input;
  const files = touch?.files ?? null;
  const before = { files: parseList<string>(head.touch), sha: head.touch_sha };
  const record = touchRecord({
    pull,
    read: files === null ? null : { sha: files.sha, files: files.paths },
    before,
    estimate: touch?.estimate ?? null,
    implementing,
  });
  sql.exec(
    "UPDATE plan_issues SET touch = ?, touch_sha = ?, touch_live = ?, blocked_by = ? WHERE issue = ?",
    record.files === null ? null : JSON.stringify(record.files),
    record.sha,
    record.live ? 1 : 0,
    blockedBy.length > 0 ? JSON.stringify(blockedBy) : null,
    issue,
  );
  if (!touchReleased({ files: before.files, live: head.touch_live === 1 }, record)) return;
  const blocked = sql
    .exec<{ issue: number }>(
      "SELECT issue FROM plan_issues WHERE turn = 'waiting' AND blocked_by IS NOT NULL AND issue != ? ORDER BY issue",
      issue,
    )
    .toArray();
  for (const w of blocked) release(w.issue);
}
