/**
 * 触るファイルの重なり（core/overlap.ts）を、オーケストレーターの台帳（plan_issues の touch・touch_sha・touch_live・overlap_with）につなぐ
 */
import { protectionOf } from "../dispatch/core/protected-paths.ts";
import type { Job, Phase, Turn } from "../flow/core/types.ts";
import type { PrFact } from "../github/core/pulls.ts";
import type { ObservedRead, ObservedTouch } from "../github/observe.ts";
import { chosenReviewScope, unreadSettingsOf } from "../repository/repository.ts";
import {
  attendedUntil,
  blockersOf,
  easingFor,
  readInFull,
  settledTouch,
  touchRecord,
  touchReleased,
} from "./core/overlap.ts";
import { reviewLeft } from "./merge-order-store.ts";
import type { PlanHost } from "./plan-host.ts";
import { type IssueRow, liveTouches, parseList, type TouchLedgers } from "./plan-store.ts";

type PlanSql = Pick<SqlStorage, "exec">;

export function touchLedgers(host: PlanHost, now: number): TouchLedgers {
  const env = host.env();
  const { PROTECTED_PATHS } = env as { PROTECTED_PATHS?: string };
  const protection = protectionOf(PROTECTED_PATHS, unreadSettingsOf(env));
  const scope = chosenReviewScope(env);
  const easing = (waiting: number) =>
    easingFor(scope, protection, () => host.afk(waiting, now) !== null);
  return { sql: host.sql, pulls: host.pulls(), now, easing };
}

type TouchPull = { state: string; headSha: string; attended?: unknown };

export type OverlapHold = { held: (job: Job) => boolean; overlapWith: () => number[] };

/** 実装の起動を、重なりで待たせるか。estimate が null（見積もりが無い・関門が切）なら待たせない */
export function overlapHold(
  ledgers: TouchLedgers,
  issue: number,
  estimate: readonly string[] | null,
): OverlapHold {
  let blocked: number[] = [];
  return {
    held: (job) => {
      if (job !== "implement" || estimate === null) return false;
      blocked = blockersOf(issue, estimate, liveTouches(ledgers, issue), ledgers.easing(issue));
      return blocked.length > 0;
    },
    overlapWith: () => blocked,
  };
}

/** 重なりが解けた待ちの受け手（空きに入るものだけを見直す） */
type Released = (issues: readonly number[]) => void;

/**
 * 見直した Issue の触るファイルと、動いているか・重なりで止めている Issue を覚える。動かなくなった・触るファイルが替わった・
 * Approve 待ちに入ったら、重なりで止めている待ちを判定し直す。ask: 変更ファイルを読ませる Issue に合図を送る
 */
export function noteTouch(
  ledgers: TouchLedgers,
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
  const full = head.touch_full === 1;
  const before = { files: parseList<string>(head.touch), sha: head.touch_sha, full };
  const record = recordOf(input, before);
  const overlapWith = waiting ? input.overlapWith : [];
  sql.exec(
    "UPDATE plan_issues SET touch = ?, touch_sha = ?, touch_full = ?, touch_live = ?, overlap_with = ? WHERE issue = ?",
    record.files === null ? null : JSON.stringify(record.files),
    record.sha,
    record.full ? 1 : 0,
    record.live ? 1 : 0,
    overlapWith.length > 0 ? JSON.stringify(overlapWith) : null,
    issue,
  );
  const was = {
    files: before.files,
    live: head.touch_live === 1,
    settled: settledTouch(head.phase, full),
  };
  if (touchReleased(was, { ...record, settled: settledTouch(decided.phase, record.full) })) {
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
  before: { files: string[] | null; sha: string | null; full: boolean },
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
 * 読めない Issue（not-found。消えた・移された）と、作り直しの途中に回の終わった Issue は、動いている側から外す。外さないと、
 * 毎時の突き合わせで読み直しても解けず、重なる待ちが止まり続ける
 */
export function dropTouch(ledgers: TouchLedgers, issue: number, released: Released): void {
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
 * PR の台帳は開いたままになる）。どちらも、数えるファイルが替わったか、全部読めたら、止めている待ちを判定し直す
 */
function noteAttendedTouch(
  ledgers: TouchLedgers,
  pr: number,
  { outcome, attendedTouch }: ObservedRead,
  released: Released,
): void {
  if (outcome === "not-found" || attendedTouch?.counted === false) {
    if (ledgers.pulls.forgetTouch(pr)) releaseBlocked(ledgers, pr, released);
    return;
  }
  const files = attendedTouch?.files ?? null;
  if (files !== null) rememberAttended(ledgers, pr, files, released);
}

function rememberAttended(
  ledgers: TouchLedgers,
  pr: number,
  files: NonNullable<ObservedTouch["files"]>,
  released: Released,
): void {
  const { pulls, now } = ledgers;
  const before = pulls.touchOf(pr);
  const full = readInFull(files.paths);
  pulls.rememberTouch(pr, { ...files, full }, now);
  if (before === null) return;
  const was = {
    files: parseList<string>(before.touch),
    live: true,
    settled: before.reach === "full",
  };
  if (touchReleased(was, { files: files.paths, live: true, settled: full })) {
    releaseBlocked(ledgers, pr, released);
  }
}

/** 読んだ姿（読めなかったことも）を、触るファイルの台帳に合わせる */
export function noteRead(
  ledgers: TouchLedgers,
  issue: number,
  read: ObservedRead,
  released: Released,
): void {
  if (read.outcome === "not-found") dropTouch(ledgers, issue, released);
  noteAttendedTouch(ledgers, issue, read, released);
}

/** 触るファイルを数えている会話の PR が閉じた出来事なら、その PR の番号（違えば null） */
export const closedCounted = (pulls: TouchLedgers["pulls"], pull: PrFact): number | null =>
  pull.kind === "pull" && !pull.open && pulls.touchOf(pull.pr) !== null ? pull.pr : null;

/** 会話で進めた PR が閉じた出来事なら、止めている待ちを判定し直す（GitHub は読まない） */
export function noteClosed(ledgers: TouchLedgers, pull: PrFact, released: Released): void {
  const pr = closedCounted(ledgers.pulls, pull);
  if (pr !== null) releaseBlocked(ledgers, pr, released);
}

type WaitRow = { issue: number; touch: string | null; overlap_with: string | null };

/** 待ちの重なりを、台帳の覚えだけで判定し直して覚える（GitHub は読まない）。答えは、重ならない待ち */
function rejudge(ledgers: TouchLedgers, waits: readonly WaitRow[]): number[] {
  if (waits.length === 0) return [];
  const live = liveTouches(ledgers, 0);
  const free: number[] = [];
  for (const w of waits) {
    const blockers = blockersOf(w.issue, parseList<string>(w.touch), live, ledgers.easing(w.issue));
    const next = blockers.length === 0 ? null : JSON.stringify(blockers);
    if (next === null) free.push(w.issue);
    if (next !== w.overlap_with) {
      ledgers.sql.exec("UPDATE plan_issues SET overlap_with = ? WHERE issue = ?", next, w.issue);
    }
  }
  return free;
}

/** まだ重なるものは、止めている Issue を新しくするだけにし、解けたものを released に渡す */
function releaseBlocked(ledgers: TouchLedgers, issue: number, released: Released): void {
  const blocked = ledgers.sql
    .exec<WaitRow>(
      "SELECT issue, touch, overlap_with FROM plan_issues WHERE turn = 'waiting' AND overlap_with IS NOT NULL AND issue != ? ORDER BY issue",
      issue,
    )
    .toArray();
  const free = rejudge(ledgers, blocked);
  if (free.length > 0) released(free);
}

/**
 * 待ちを止めている会話の PR の、いちばん早い数える期限（無ければ null）。過ぎた期限も返す（releaseExpired が判定し直すと、
 * その PR は overlap_with から外れる）
 */
function attendedExpiryAt({ sql, pulls }: Pick<TouchLedgers, "sql" | "pulls">): number | null {
  // turn != 'done' は、部分索引 plan_issues_open を使わせるため（無いと、合図のたびに済んだ Issue も全部読む）
  const blockers = new Set(
    sql
      .exec<{ overlap_with: string }>(
        "SELECT overlap_with FROM plan_issues WHERE turn != 'done' AND turn = 'waiting' AND overlap_with IS NOT NULL",
      )
      .toArray()
      .flatMap((r) => parseList<number>(r.overlap_with) ?? []),
  );
  if (blockers.size === 0) return null;
  const times = pulls.openTouches([...blockers]).map(attendedUntil);
  return times.length === 0 ? null : Math.min(...times);
}

type Wake = { wakeReleased: (free: readonly number[], now: number) => void };

/** 会話の PR を数える期限が来ていたら、止めている待ちを判定し直す（GitHub は読まない） */
function releaseExpired(
  host: PlanHost,
  { overlapGate }: { overlapGate: boolean },
  wake: Wake,
): void {
  if (!overlapGate) return;
  const ledgers = touchLedgers(host, host.now());
  const at = attendedExpiryAt(ledgers);
  // Issue の番号は 1 からなので、0 を渡して、除く Issue を無しにする
  if (at !== null && at <= ledgers.now)
    releaseBlocked(ledgers, 0, (free) => wake.wakeReleased(free, ledgers.now));
}

/** アラームのたびに、見直しを取る前に、会話の PR を数える期限と、AFK の始まりで変わる Issue を見直しに積む */
export function wakeOnAlarm(
  host: PlanHost,
  engine: Parameters<typeof reviewLeft>[1] & { settings(): { overlapGate: boolean } },
  wake: Wake,
): void {
  releaseExpired(host, engine.settings(), wake);
  reviewLeft(host, engine);
}

/** アラームを掛ける、いちばん近い時刻。会話の PR を数える期限は保存せず、毎回台帳から求める */
export function wakeAt(host: PlanHost, gate: boolean, due: number | null): number | null {
  const expiry = gate ? attendedExpiryAt({ sql: host.sql, pulls: host.pulls() }) : null;
  if (expiry === null) return due;
  return due === null ? expiry : Math.min(due, expiry);
}

/**
 * 待ちに入った後で動き出した仕事と重なる実装の待ちを、止めたものとして覚える（同じファイルを触る待ちが並ぶときに、
 * 1 件ずつ起こして読んでは止めないため）
 */
export function holdOverlapped(ledgers: TouchLedgers): void {
  const waits = ledgers.sql
    .exec<WaitRow>(
      `SELECT issue, touch, overlap_with FROM plan_issues
       WHERE turn = 'waiting' AND job = 'implement' AND overlap_with IS NULL AND touch IS NOT NULL`,
    )
    .toArray();
  rejudge(ledgers, waits);
}

/** 関門を切にした後も、前に止めた待ちが候補と関門の数えから外れたままにならないようにする */
export function forgetOverlaps(sql: PlanSql): void {
  sql.exec("UPDATE plan_issues SET overlap_with = NULL WHERE overlap_with IS NOT NULL");
}
