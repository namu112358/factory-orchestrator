/**
 * 触るファイルの重なり（core/overlap.ts）を、オーケストレーターの台帳（plan_issues の touch・touch_sha・touch_live・overlap_with）につなぐ
 */
import type { Job, Phase, Turn } from "../flow/core/types.ts";
import type { ObservedTouch } from "../github/observe.ts";
import { blockersOf, touchRecord, touchReleased } from "./core/overlap.ts";
import { type IssueRow, liveTouches, parseList } from "./plan-store.ts";

type PlanSql = Pick<SqlStorage, "exec">;

type TouchPull = { state: string; headSha: string; attended?: unknown };

export type OverlapHold = { held: (job: Job) => boolean; overlapWith: () => number[] };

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
    overlapWith: () => blocked,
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
    pull: TouchPull | null;
    touch: ObservedTouch | undefined;
    /** この見直しで決めたこと（fired: 起動した仕事） */
    decided: { phase: Phase; job: Job | null; fired: Job | undefined; turn: Turn };
    overlapWith: readonly number[];
  },
): void {
  const { issue, head, decided } = input;
  const waiting = decided.turn === "waiting";
  // 実装の待ちが現れた: PR の変更ファイルをまだ読んでいない動いている Issue（実装中を除く）に読ませる（次の見直しで重なりに数える）
  if (enteredImplementWait(head, decided)) askUnread(sql, issue, release);
  const before = { files: parseList<string>(head.touch), sha: head.touch_sha };
  const record = recordOf(input, before);
  const overlapWith = waiting ? input.overlapWith : [];
  sql.exec(
    "UPDATE plan_issues SET touch = ?, touch_sha = ?, touch_live = ?, overlap_with = ? WHERE issue = ?",
    record.files === null ? null : JSON.stringify(record.files),
    record.sha,
    record.live ? 1 : 0,
    overlapWith.length > 0 ? JSON.stringify(overlapWith) : null,
    issue,
  );
  if (touchReleased({ files: before.files, live: head.touch_live === 1 }, record)) {
    releaseBlocked(sql, issue, release);
  }
}

type NoteInput = Parameters<typeof noteTouch>[2];

const enteredImplementWait = (head: IssueRow, decided: NoteInput["decided"]): boolean =>
  decided.turn === "waiting" &&
  decided.job === "implement" &&
  !(head.turn === "waiting" && head.job === "implement");

/** 会話で進めた PR は、変更ファイルを読まないので重なりに数えない */
const countedPull = (pull: TouchPull | null): TouchPull | null =>
  pull?.state === "open" && pull.attended === undefined ? pull : null;

function recordOf(
  { pull, touch, decided }: NoteInput,
  before: { files: string[] | null; sha: string | null },
): ReturnType<typeof touchRecord> {
  const files = touch?.files ?? null;
  return touchRecord({
    pull: countedPull(pull),
    read: files === null ? null : { sha: files.sha, files: files.paths },
    before,
    estimate: touch?.estimate ?? null,
    implementing: decided.fired === "implement" || decided.phase === "implementing",
  });
}

function askUnread(sql: PlanSql, issue: number, release: (issue: number) => void): void {
  const unread = sql
    .exec<{ issue: number }>(
      `SELECT issue FROM plan_issues WHERE touch_live = 1 AND touch_sha IS NULL
         AND COALESCE(phase, '') != 'implementing' AND issue != ? ORDER BY issue`,
      issue,
    )
    .toArray();
  for (const w of unread) release(w.issue);
}

/**
 * 読めない Issue（not-found。消えた・移された）は、動いている側から外す。外さないと、毎時の突き合わせで読み直しても解けず、
 * 重なる待ちが止まり続ける
 */
export function dropTouch(sql: PlanSql, issue: number, release: (issue: number) => void): void {
  const was = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM plan_issues WHERE issue = ? AND touch_live = 1",
      issue,
    )
    .one().n;
  if (was === 0) return;
  sql.exec("UPDATE plan_issues SET touch_live = 0 WHERE issue = ?", issue);
  releaseBlocked(sql, issue, release);
}

function releaseBlocked(sql: PlanSql, issue: number, release: (issue: number) => void): void {
  const blocked = sql
    .exec<{ issue: number }>(
      "SELECT issue FROM plan_issues WHERE turn = 'waiting' AND overlap_with IS NOT NULL AND issue != ? ORDER BY issue",
      issue,
    )
    .toArray();
  for (const w of blocked) release(w.issue);
}
