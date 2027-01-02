/** GitHub で読めない待ちの印（plan_issues の unreadable_since）と、外してよいかの控え（判定は core/unreadable.ts） */
import { limitOf } from "../flow/core/limits.ts";
import type { ObservedRead } from "../github/observe.ts";
import { leavesQueue } from "./core/unreadable.ts";
import { issueRow, type PlanSql } from "./plan-store.ts";

/** 続けて読み直す回数。超えたら記録して、毎時の突き合わせに任せる */
export const MAX_READ_ATTEMPTS = limitOf("read-attempts");

/** 最後に待ちを候補から外した後に、どれかの Issue を読めたか */
const READ_OK_KEY = "plan.readOk";

type Store = { sql: PlanSql; kv: SyncKvStorage };

const readOkSince = (kv: SyncKvStorage): boolean => kv.get<boolean>(READ_OK_KEY) === true;

/** 読めた Issue の印だけを消す（ほかの印も消すと、消えた待ちが 2 件あるときに、互いの印を消し合ってふさがれ続ける） */
export function noteReadable({ sql, kv }: Store, issue: number): void {
  sql.exec(
    "UPDATE plan_issues SET unreadable_since = NULL WHERE issue = ? AND unreadable_since IS NOT NULL",
    issue,
  );
  if (!readOkSince(kv)) kv.put(READ_OK_KEY, true);
}

/**
 * 読めなかった待ちを、決まりに当たれば枠の候補から外す（外したら true）。待ちの行と並び（waiting_since・queue_rank）は触らない
 * ので、読めたら元の並びに戻る
 */
export function leaveQueue(
  { sql, kv }: Store,
  issue: number,
  read: Pick<ObservedRead, "outcome"> & { attempts: number },
  now: number,
): boolean {
  const row = issueRow(sql, issue);
  const state = {
    turn: row?.turn ?? null,
    marked: (row?.unreadable_since ?? null) !== null,
    readOk: readOkSince(kv),
  };
  if (!leavesQueue({ ...read, ...state }, MAX_READ_ATTEMPTS)) return false;
  sql.exec("UPDATE plan_issues SET unreadable_since = ? WHERE issue = ?", now, issue);
  kv.put(READ_OK_KEY, false);
  return true;
}

/** 読めなかった見直しを、もう一度積む */
export function requeueRead(
  sql: PlanSql,
  r: { issue: number; urgent: boolean; attempts: number; cause: string },
  dueAt: number,
): void {
  sql.exec(
    `INSERT INTO plan_pending (issue, due_at, urgent, attempts, cause, taken) VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT (issue) DO UPDATE SET due_at = MIN(plan_pending.due_at, excluded.due_at),
       attempts = MAX(plan_pending.attempts, excluded.attempts)`,
    r.issue,
    dueAt,
    r.urgent ? 1 : 0,
    r.attempts,
    r.cause,
  );
}
