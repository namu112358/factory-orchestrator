import type { SqlExec } from "../d1/sql-meter.ts";
import type { OwnerRecord, Placed } from "../flow/core/person.ts";
import type { Handoff } from "./core/assign.ts";

/** runOwner: 今の回を起動したときの持ち主。handoff: 書き終えていない、担当者の付け替えの頼み */
type OwnerRow = OwnerRecord & { runOwner: string | null; handoff: Handoff | null };

export function loadOwner(sql: SqlExec, issue: number): OwnerRow | null {
  const row = sql
    .exec<{
      marked_by: string | null;
      marked_at: number | null;
      assignee: string | null;
      assignees: string | null;
      author: string | null;
      seen_at: number | null;
      run_owner: string | null;
      placed: string | null;
      handoff: string | null;
    }>("SELECT * FROM issue_owners WHERE issue = ?", issue)
    .toArray()[0];
  if (!row) return null;
  return {
    markedBy: row.marked_by,
    markedAt: row.marked_at,
    assignee: row.assignee,
    assignees: row.assignees === null ? null : (JSON.parse(row.assignees) as string[]),
    author: row.author,
    seenAt: row.seen_at,
    runOwner: row.run_owner,
    placed: row.placed === null ? null : (JSON.parse(row.placed) as Placed[]),
    handoff: row.handoff === null ? null : (JSON.parse(row.handoff) as Handoff),
  };
}
