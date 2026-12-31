/**
 * 触るファイルの重なり（core/overlap.ts）を、オーケストレーターの台帳（plan_issues の touch・touch_sha・touch_live・overlap_with）につなぐ
 */
import { urgentRank } from "../flow/core/triage.ts";
import type { Job, Phase, Turn } from "../flow/core/types.ts";
import type { PrFact } from "../github/core/pulls.ts";
import type { ObservedRead, ObservedTouch } from "../github/observe.ts";
import {
  blockersOf,
  EARLIER_WAIT_MS,
  goesBefore,
  touchRecord,
  touchReleased,
} from "./core/overlap.ts";
import type { PlanHost } from "./plan-host.ts";
import {
  type IssueRow,
  liveTouches,
  longWaits,
  parseList,
  type TouchLedgers,
  type WaitTouch,
} from "./plan-store.ts";

type PlanSql = Pick<SqlStorage, "exec">;

export const touchLedgers = (host: PlanHost, now: number): TouchLedgers => ({
  sql: host.sql,
  pulls: host.pulls(),
  now,
});

type TouchPull = { state: string; headSha: string; attended?: unknown };

/** startsAlone: 重なりのほかに始められない理由の無い待ちだけを残す（plan-refine.ts） */
export type OverlapLedgers = TouchLedgers & {
  startsAlone: (waits: readonly WaitTouch[], except: number) => WaitTouch[];
};

type Later = {
  issue: number;
  files: readonly string[] | null;
  since: number;
  rank: number | null;
};

/** 後の実装を止めている Issue（動いている仕事と、先の待ち）を答える関数。台帳は、作るときに 1 回だけ読む */
function blockersIn(ledgers: OverlapLedgers, except: number): (later: Later) => number[] {
  const { sql, now } = ledgers;
  const live = liveTouches(ledgers, except);
  const long = longWaits(sql, { before: now - EARLIER_WAIT_MS, except });
  const waits = ledgers.startsAlone(long, except).map((w) => ({
    issue: w.issue,
    since: w.waiting_since,
    files: parseList<string>(w.touch) ?? [],
  }));
  return ({ issue, files, since, rank }) => {
    const later = { issue, since, urgent: rank !== null && urgentRank(rank) };
    return blockersOf(issue, files, [...live, ...waits.filter((w) => goesBefore(w, later, now))]);
  };
}

export type OverlapHold = {
  held: (first: { job: Job; rank: number }, waitingSince: number) => boolean;
  overlapWith: () => number[];
};

/** 実装の起動を、重なりで待たせるか。estimate が null（見積もりが無い・関門が切）なら待たせない */
export function overlapHold(
  ledgers: OverlapLedgers,
  issue: number,
  estimate: readonly string[] | null,
): OverlapHold {
  let blocked: number[] = [];
  return {
    held: ({ job, rank }, since) => {
      if (job !== "implement" || estimate === null) return false;
      blocked = blockersIn(ledgers, issue)({ issue, files: estimate, since, rank });
      return blocked.length > 0;
    },
    overlapWith: () => blocked,
  };
}

/** 重なりが解けた待ちの受け手（空きに入るものだけを見直す） */
type Released = (issues: readonly number[]) => void;

/**
 * 見直した Issue の触るファイルと、動いているか・重なりで止めている Issue を覚える。動かなくなった・触るファイルが替わったら、
 * 重なりで止めている待ちを判定し直す。ask: 変更ファイルを読ませる Issue に合図を送る
 */
export function noteTouch(
  ledgers: OverlapLedgers,
  { ask, released }: { ask: (issue: number) => void; released: Released },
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
  const { sql } = ledgers;
  const { issue, head, decided } = input;
  const waiting = decided.turn === "waiting";
  // 実装の待ちが現れた: PR の変更ファイルをまだ読んでいない動いている Issue（実装中を除く）に読ませる（次の見直しで重なりに数える）
  if (enteredImplementWait(head, decided)) askUnread(sql, issue, ask);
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
    releaseBlocked(ledgers, issue, released);
  }
}

type NoteInput = Parameters<typeof noteTouch>[2];

const enteredImplementWait = (head: IssueRow, decided: NoteInput["decided"]): boolean =>
  decided.turn === "waiting" &&
  decided.job === "implement" &&
  !(head.turn === "waiting" && head.job === "implement");

/** 会話で進めた PR は、PR の台帳から数える（noteAttendedTouch）ので、ここでは数えない */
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

function askUnread(sql: PlanSql, issue: number, ask: (issue: number) => void): void {
  const unread = sql
    .exec<{ issue: number }>(
      `SELECT issue FROM plan_issues WHERE touch_live = 1 AND touch_sha IS NULL
         AND COALESCE(phase, '') != 'implementing' AND issue != ? ORDER BY issue`,
      issue,
    )
    .toArray();
  for (const w of unread) ask(w.issue);
}

/**
 * 読めない Issue（not-found。消えた・移された）は、動いている側から外す。外さないと、毎時の突き合わせで読み直しても解けず、
 * 重なる待ちが止まり続ける
 */
function dropTouch(ledgers: OverlapLedgers, issue: number, released: Released): void {
  const { sql } = ledgers;
  const was = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM plan_issues WHERE issue = ? AND touch_live = 1",
      issue,
    )
    .one().n;
  if (was === 0) return;
  sql.exec("UPDATE plan_issues SET touch_live = 0 WHERE issue = ?", issue);
  releaseBlocked(ledgers, issue, released);
}

/**
 * 会話で進めた PR の触るファイルを覚える。閉じた・見つからない・数える PR でないと読んだら消す（閉じた出来事を取りこぼすと、
 * PR の台帳は開いたままになる）。どちらも、数えるファイルが替わったら、止めている待ちを判定し直す
 */
function noteAttendedTouch(
  ledgers: OverlapLedgers,
  pr: number,
  { outcome, attendedTouch }: ObservedRead,
  released: Released,
): void {
  const { pulls, now } = ledgers;
  if (outcome === "not-found" || attendedTouch?.counted === false) {
    if (pulls.forgetTouch(pr)) releaseBlocked(ledgers, pr, released);
    return;
  }
  const files = attendedTouch?.files ?? null;
  if (files === null) return;
  const before = parseList<string>(pulls.touchOf(pr));
  pulls.rememberTouch(pr, files, now);
  const after = { files: files.paths, sha: files.sha, live: true };
  if (touchReleased({ files: before, live: before !== null }, after)) {
    releaseBlocked(ledgers, pr, released);
  }
}

/** 読んだ姿（読めなかったことも）を、触るファイルの台帳に合わせる */
export function noteRead(
  ledgers: OverlapLedgers,
  issue: number,
  read: ObservedRead,
  released: Released,
): void {
  if (read.outcome === "not-found") dropTouch(ledgers, issue, released);
  noteAttendedTouch(ledgers, issue, read, released);
}

/** 会話で進めた PR が閉じた出来事なら、止めている待ちを判定し直す（GitHub は読まない） */
export function noteClosed(ledgers: OverlapLedgers, pull: PrFact, released: Released): void {
  if (pull.kind !== "pull" || pull.open) return;
  if (ledgers.pulls.touchOf(pull.pr) === null) return;
  releaseBlocked(ledgers, pull.pr, released);
}

type WaitRow = Pick<IssueRow, "issue" | "touch" | "overlap_with" | "waiting_since" | "queue_rank">;

const WAIT_COLUMNS = "issue, touch, overlap_with, waiting_since, queue_rank";

/** 待ちの重なりを、台帳の覚えだけで判定し直して覚える（GitHub は読まない）。答えは、重ならない待ち */
function rejudge(ledgers: OverlapLedgers, waits: readonly WaitRow[]): number[] {
  if (waits.length === 0) return [];
  const blockers = blockersIn(ledgers, 0);
  const free: number[] = [];
  for (const w of waits) {
    const found = blockers({
      issue: w.issue,
      files: parseList<string>(w.touch),
      since: w.waiting_since ?? ledgers.now,
      rank: w.queue_rank,
    });
    const next = found.length === 0 ? null : JSON.stringify(found);
    if (next === null) free.push(w.issue);
    if (next !== w.overlap_with) {
      ledgers.sql.exec("UPDATE plan_issues SET overlap_with = ? WHERE issue = ?", next, w.issue);
    }
  }
  return free;
}

/** まだ重なるものは、止めている Issue を新しくするだけにし、解けたものを released に渡す */
function releaseBlocked(ledgers: OverlapLedgers, issue: number, released: Released): void {
  const blocked = ledgers.sql
    .exec<WaitRow>(
      `SELECT ${WAIT_COLUMNS} FROM plan_issues
       WHERE turn = 'waiting' AND overlap_with IS NOT NULL AND issue != ? ORDER BY issue`,
      issue,
    )
    .toArray();
  const free = rejudge(ledgers, blocked);
  if (free.length > 0) released(free);
}

/**
 * 実装の待ちを全部判定し直す。待ちに入った後で動き出した仕事や先の待ちと重なるものは、止めたものとして覚える（同じファイルを
 * 触る待ちが並ぶときに、1 件ずつ起こして読んでは止めないため）。先の待ちが始められなくなったら、止めていた待ちを解く
 */
export function rejudgeWaits(ledgers: OverlapLedgers): void {
  const waits = ledgers.sql
    .exec<WaitRow>(
      `SELECT ${WAIT_COLUMNS} FROM plan_issues
       WHERE turn != 'done' AND turn = 'waiting'
         AND ((job = 'implement' AND touch IS NOT NULL) OR overlap_with IS NOT NULL)`,
    )
    .toArray();
  rejudge(ledgers, waits);
}

/** 関門を切にした後も、前に止めた待ちが候補と関門の数えから外れたままにならないようにする */
export function forgetOverlaps(sql: PlanSql): void {
  sql.exec("UPDATE plan_issues SET overlap_with = NULL WHERE overlap_with IS NOT NULL");
}
