import { hourOf } from "../d1/core/d1-pace.ts";
import type { AutoLine } from "../flow/core/flow.ts";
import type { Remaining } from "../flow/core/remaining.ts";
import type { SplitOrigin } from "../flow/core/split.ts";
import type { DoneOutcome, Job, RefineLane, RunEnd, Turn, WaitReason } from "../flow/core/types.ts";
import type { PullLedger } from "../github/pull-ledger.ts";
import { autoPickDay } from "./core/auto-pick.ts";
import type { HandedBack } from "./core/label-of.ts";
import { attendedCounts, type easingFor, type LiveTouch, settledTouch } from "./core/overlap.ts";
import { startOf } from "./core/plan-ledger.ts";
import type { Ledger, RunRow, WaitRow } from "./core/plan.ts";
import { UNDERWAY_SQL } from "./core/remake.ts";
import { encodeRequested, parseRequested } from "./core/requeue.ts";
import { addColumns, RUN_COLUMNS } from "./run-columns.ts";
import { addStackColumns, type StackColumns, stackOf, stackValues } from "./stack-columns.ts";

/** 台帳の表（src/director/plan.ts の PlanEngine が持つ）。オーケストレーターの数える包みを受ける */
export type PlanSql = Pick<SqlStorage, "exec">;

/** 起動を待たせる理由。unassigned: 担当者が空・handoff: 担当者の付け替えの書き込み待ち */
export type OwnerHold = "unassigned" | "handoff";

export type IssueRow = {
  issue: number;
  closed_at: number | null;
  run_floor: number;
  phase: string | null;
  wait: string | null;
  job: Job | null;
  next_at: number | null;
  reviewed_at: number | null;
  turn: Turn;
  waiting_since: number | null;
  passed: number;
  phase_since: number | null;
  labels_key: string | null;
  labels_seq: number | null;
  ready_key: string | null;
  mode_add: string | null;
  assessed_at: number | null;
  assess_labels: string | null;
  handed_back: HandedBack;
  note_run: number | null;
  approval_id: string | null;
  labels_at: number | null;
  conflict_sha: string | null;
  conflict_rechecks: number;
  update_key: string | null;
  queue_rank: number | null;
  touch: string | null;
  touch_sha: string | null;
  touch_live: number;
  touch_full: number | null;
  overlap_with: string | null;
  blocked_by: number | null;
  auto_skip: string | null;
  linked_hold: number | null;
  excluded: number | null;
  refine_lane: RefineLane | null;
  unreadable_since: number | null;
  owner_hold: OwnerHold | null;
  remaining: string | null;
  started_body: string | null;
  started_labels: string | null;
  seen_stamp: string | null;
  auto_line: AutoLine | null;
  wide_run: number | null;
  split_origin: SplitOrigin | null;
  continues: number;
  carried: string | null;
  continue_wait: string | null;
  research_taking: number | null;
};

type RunTableRow = {
  run: number;
  job: Job;
  owner: string | null;
  pr: number | null;
  sha: string | null;
  requested_at: number;
  fired_at: number | null;
  claimed_at: number | null;
  alive_at: number | null;
  end: RunEnd | null;
  ended_at: number | null;
  made_pr: number | null;
  body_only: number | null;
  conflict_only: number | null;
  passed_since: number | null;
  recalled: number | null;
  findings: string | null;
} & StackColumns;

type WaitTableRow = {
  reason: WaitReason;
  since: number;
  label_written_at: number | null;
  released_at: number | null;
  label_cleared_at: number | null;
  run: number | null;
  sha: string | null;
  told_at: number | null;
  answered_at: number | null;
  unfinished: number | null;
};

export function initPlanTables(sql: PlanSql): void {
  createPlanTables(sql);
  createReadTables(sql);
  addPlanColumns(sql);
  // 控え（views。GET /state）が、済んだ Issue を全部は読まないための部分索引
  sql.exec(`
    CREATE INDEX IF NOT EXISTS plan_issues_open ON plan_issues (issue) WHERE turn != 'done';
    CREATE INDEX IF NOT EXISTS plan_issues_done ON plan_issues (reviewed_at) WHERE turn = 'done';
  `);
}

function createReadTables(sql: PlanSql): void {
  sql.exec(`
    -- 時間帯ごとに GitHub を読んだ回数
    CREATE TABLE IF NOT EXISTS plan_reads (hour INTEGER PRIMARY KEY, calls INTEGER NOT NULL);
    -- 読みのトークンの枠の残りの控え（github/core/rate-limit.ts の RateLimit。トークンの出所 TokenSource ごとに 1 行）
    CREATE TABLE IF NOT EXISTS plan_rate_limits (
      source TEXT PRIMARY KEY, max INTEGER NOT NULL, remaining INTEGER NOT NULL, reset_at INTEGER NOT NULL
    );
  `);
}

function createPlanTables(sql: PlanSql): void {
  sql.exec(`
    -- Issue ごとの台帳の頭（仕事のまとまりの終わり closed_at）と、見直しの答えの控え（決めるのには使わない）。
    -- run_floor: 台帳を作った時に、その Issue で前に使っていた回の番号（起動する回をこれより上にする）。
    -- turn・waiting_since・passed: 関門で数える番（待ちの順は、待ちに入った時刻を持つ。#125 と同じ決め方）。
    -- labels_key・labels_seq・ready_key: 送ったばかりの書き込み（同じ書き込みを 2 度送らない）。status_key は使わない（前の版の列）。
    -- mode_add: 整えか調査の回の終わり（/done の refined・refined-interactive・researched）で 1 度だけ書くラベル（進め方の next:implement か next:human。
    -- カンマでつなぐ。前の名前の値も読める。書き終えるか、今の姿にあれば、そのラベルを消す。Issue #353）
    CREATE TABLE IF NOT EXISTS plan_issues (
      issue INTEGER PRIMARY KEY,
      closed_at INTEGER,
      run_floor INTEGER NOT NULL DEFAULT 0,
      phase TEXT, wait TEXT, job TEXT, next_at INTEGER, reviewed_at INTEGER,
      turn TEXT NOT NULL DEFAULT 'human',
      waiting_since INTEGER,
      passed INTEGER NOT NULL DEFAULT 0,
      phase_since INTEGER,
      labels_key TEXT, labels_seq INTEGER, status_key TEXT, ready_key TEXT, mode_add TEXT
    );
    -- 回の行（core/plan.ts の RunRow）。fire_status: 起動の結果（pending・fired・failed。plan は読まない）
    CREATE TABLE IF NOT EXISTS plan_runs (
      issue INTEGER NOT NULL, run INTEGER NOT NULL, job TEXT NOT NULL, owner TEXT,
      pr INTEGER, sha TEXT, requested_at INTEGER NOT NULL, fired_at INTEGER, claimed_at INTEGER,
      alive_at INTEGER, end TEXT, ended_at INTEGER, made_pr INTEGER,
      PRIMARY KEY (issue, run)
    );
    -- 人待ちの行（core/plan.ts の WaitRow。解いた行も残す。seq は Issue の中の順）
    CREATE TABLE IF NOT EXISTS plan_waits (
      issue INTEGER NOT NULL, seq INTEGER NOT NULL, reason TEXT NOT NULL, since INTEGER NOT NULL,
      label_written_at INTEGER, released_at INTEGER, label_cleared_at INTEGER,
      run INTEGER, sha TEXT, told_at INTEGER,
      PRIMARY KEY (issue, seq)
    );
    -- 頭の commit の行（core/plan.ts の HeadRow）
    CREATE TABLE IF NOT EXISTS plan_heads (
      issue INTEGER NOT NULL, pr INTEGER NOT NULL, sha TEXT NOT NULL, first_seen_at INTEGER NOT NULL,
      PRIMARY KEY (issue, pr, sha)
    );
    -- 見直しの待ち。同じ Issue の合図は 1 行にまとめる（due_at は早いほう）。urgent: 0 は急がない（毎時の突き合わせ・生存の知らせ）
    CREATE TABLE IF NOT EXISTS plan_pending (
      issue INTEGER PRIMARY KEY, due_at INTEGER NOT NULL, urgent INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, cause TEXT NOT NULL
    );
    -- 書き手の書き込みの権限を受け口が聞けなかった答えのコメント（login は小文字。at はコメントの時刻）。
    -- 見直しのたびに聞き直し、聞けたら消す（権限があれば答えとして台帳に書く）
    CREATE TABLE IF NOT EXISTS plan_answer_checks (
      issue INTEGER NOT NULL, comment_id INTEGER NOT NULL, login TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (issue, comment_id)
    );
    -- このリポジトリの PR に付いた門のチェック（GATE_CHECKS の名前）と、最後に見た時刻（GATE_KNOWN_MS）
    CREATE TABLE IF NOT EXISTS plan_gates (name TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);
    -- 自動のリファインメントで拾った件数（day は core/auto-pick.ts の autoPickDay。今日の 1 行だけ）
    CREATE TABLE IF NOT EXISTS plan_auto_picks (day INTEGER PRIMARY KEY, picks INTEGER NOT NULL);
  `);
}

/** plan_issues に後から足した 1 列ずつの列（前の版の DO の SQLite にも足す）。並びは足した順 */
const PLAN_COLUMNS: readonly (readonly [name: string, type: string])[] = [
  // approval_id: Approve 待ちの入りの ID（D1 の approval_waits の行。入るたびに作り、出たら消す）
  ["approval_id", "TEXT"],
  // labels_at: ラベルの書き込みを送った時刻（書き終えないまま LABEL_RESEND_MS を過ぎたら、送り直す）
  ["labels_at", "INTEGER"],
  // conflict_sha: 前の見直しで土台との衝突を読んだ頭の commit（衝突していないと読んだら NULL）・conflict_rechecks: 衝突が計算中で
  // 続けて読み直した回数
  ["conflict_sha", "TEXT"],
  ["conflict_rechecks", "INTEGER NOT NULL DEFAULT 0"],
  // update_key: オーケストレーターが最後に土台の取り込みを頼んだ PR・頭の commit・時刻（core/requeue.ts。消さない）
  ["update_key", "TEXT"],
  // note_run: refined-interactive か researched を受けた回（決まった文のコメントを 1 回書くまで残す）
  ["note_run", "INTEGER"],
  // queue_rank: 関門の待ちの並びの順（core/plan.ts の Plan.rank）。前の版の行は NULL（core/gate.ts の UNRANKED として数える）
  ["queue_rank", "INTEGER"],
];

/** touch の組の後に足した列 */
const HOLD_COLUMNS: readonly (readonly [name: string, type: string])[] = [
  // blocked_by: 前提の Issue が開いていて着手を止めたときの、開いている前提の数（core/plan.ts の Plan.blockedBy）
  ["blocked_by", "INTEGER"],
  // auto_skip: 自動で拾える新しい Issue を、書いた人で拾わなかった理由（core/plan-ledger.ts の Planned。GET /state に出す）
  ["auto_skip", "TEXT"],
  // linked_hold: 閉じる言葉でこの Issue を指す人の PR があるので起動しなかったときの、その PR の番号（core/plan-ledger.ts の Planned）
  ["linked_hold", "INTEGER"],
  // excluded: 実装しない種類なので着手を止めた（core/plan.ts の Plan.excluded）
  ["excluded", "INTEGER"],
  // assessed_at: リファインメントの見立てを確定した時刻（あれば、後から届いた見立ては捨てる）
  ["assessed_at", "INTEGER"],
  // assess_labels: 確定した見立てのうち、まだ書き終えていないもの（カンマでつなぐ。書き終えるか、今の姿がそろえば消す）
  ["assess_labels", "TEXT"],
  // handed_back: 整えか調査の回が付けた next:human が、付いたままか（core/label-of.ts の HandedBack）
  ["handed_back", "TEXT"],
  // refine_lane: リファインメントの枠の列。動いている回は、起動したときの列のまま（plan-refine.ts の laneKept）
  ["refine_lane", "TEXT"],
  // unreadable_since: GitHub で読めないので、枠の候補から外した時刻（core/unreadable.ts。読めたら NULL）
  ["unreadable_since", "INTEGER"],
  // owner_hold: 担当者が決まるのを待って起動を待たせている理由（OwnerHold。待たせていなければ NULL）
  ["owner_hold", "TEXT"],
  // touch_full: touch が、頭 touch_sha の変更ファイルの全部か（core/overlap.ts の TouchRecord.full）。前の版の行は NULL（分からない）
  ["touch_full", "INTEGER"],
  // remaining: 分けた PR の、同じ Issue で続ける分（flow/core/remaining.ts の Remaining の JSON。形が合わなければ JSON の null・
  // 送られなければ NULL）
  ["remaining", "TEXT"],
  // started_body・started_labels: 実装を始めたときの Issue の本文とラベル（JSON の配列）。残りを続けてよいかを決めるとき、
  // 「目的」「受入条件」と危険度・手間が変わっていないかを比べる（core/continue.ts の ContinueFacts.started）
  ["started_body", "TEXT"],
  ["started_labels", "TEXT"],
  // seen_stamp: 最後に成功した見直しで読んだ Issue の印（core/sweep-skip.ts の stampToKeep。毎時の突き合わせで、一覧と比べる）
  ["seen_stamp", "TEXT"],
  // auto_line: 整え・実装の回が使う、自動で進める上限（flow.json の scope の線。plan-line.ts）。前の版の行は NULL（標準）
  ["auto_line", "TEXT"],
  // wide_run: 標準の上限の外の Issue を、広い段階なので人に渡さず実装へ進めた、整えの回
  ["wide_run", "INTEGER"],
  // split_origin: 分割で作った子の、元の Issue を書いた人の信頼（最初に読んだ値。子でなければ NULL）
  ["split_origin", "TEXT"],
  // continues: 人が合図を付けてから、分けた PR の残りを自動で続けた回数・carried: 最後に続けると決めたときの残り（続きの回の `/claim` に渡し、
  // 次の残りと比べる）・continue_wait: 続けずに人を待った理由（plan-continue.ts）
  ["continues", "INTEGER NOT NULL DEFAULT 0"],
  ["carried", "TEXT"],
  ["continue_wait", "TEXT"],
  // research_taking: 調査の始まりの合図を外し中なら 1（core/label-of.ts の takingNext）
  ["research_taking", "INTEGER"],
];

function addPlanColumns(sql: PlanSql): void {
  const columns = sql.exec("SELECT * FROM plan_issues LIMIT 0").columnNames;
  addColumns(sql, "plan_issues", columns, PLAN_COLUMNS);
  // touch: 触るファイル（JSON の配列。分からなければ NULL）・touch_sha: PR の変更ファイルを読んだ頭の commit（見積もりなら NULL）・
  // touch_live: 動いている（開いた PR がある・実装の回が動いている）・overlap_with: 重なりで着手を止めている Issue（JSON の配列）。
  // core/overlap.ts
  if (!columns.includes("touch")) {
    sql.exec(`ALTER TABLE plan_issues ADD COLUMN touch TEXT;
      ALTER TABLE plan_issues ADD COLUMN touch_sha TEXT;
      ALTER TABLE plan_issues ADD COLUMN touch_live INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE plan_issues ADD COLUMN overlap_with TEXT`);
  }
  addColumns(sql, "plan_issues", columns, HOLD_COLUMNS);
  // answered_at: 答え待ちに、問いより後の人の答えのコメントが届いた時刻（core/plan.ts の WaitRow.answeredAt）
  const waits = sql.exec("SELECT * FROM plan_waits LIMIT 0").columnNames;
  if (!waits.includes("answered_at")) {
    sql.exec("ALTER TABLE plan_waits ADD COLUMN answered_at INTEGER");
  }
  // unfinished: 会話で進めた PR のチェックが付かない・終わらないので入った人待ち（core/plan.ts の WaitRow.unfinished）。前の版の行は NULL
  if (!waits.includes("unfinished")) {
    sql.exec("ALTER TABLE plan_waits ADD COLUMN unfinished INTEGER");
  }
  const runs = sql.exec("SELECT * FROM plan_runs LIMIT 0").columnNames;
  addColumns(sql, "plan_runs", runs, RUN_COLUMNS);
  addStackColumns(sql, runs);
  // taken: 見直しを始めた（読み終えて決めるまで行を残す。途中で落ちても、TAKEN_LEASE_MS 後にもう一度見直す）。
  // 見直しの間に届いた合図は 0 に戻し、見直しの後も行を残す（次の 1 回）
  const pending = sql.exec("SELECT * FROM plan_pending LIMIT 0").columnNames;
  if (!pending.includes("taken")) {
    sql.exec("ALTER TABLE plan_pending ADD COLUMN taken INTEGER NOT NULL DEFAULT 0");
  }
}

export function issueRow(sql: PlanSql, issue: number): IssueRow | null {
  return (
    sql.exec<IssueRow>("SELECT * FROM plan_issues WHERE issue = ?", issue).toArray()[0] ?? null
  );
}

/** 取った見直しの待ちを消す。見直しの間に合図が届いた行は残す */
export function dropTaken(sql: PlanSql, issue: number): void {
  sql.exec("DELETE FROM plan_pending WHERE issue = ? AND taken = 1", issue);
}

/** 開いた PR のある Issue（前の見直しでレビュー待ち・Approve 待ち） */
export function issuesWithPull(sql: PlanSql): number[] {
  return sql
    .exec<{ issue: number }>(
      "SELECT issue FROM plan_issues WHERE phase IN ('review-wait', 'approve-wait') ORDER BY issue",
    )
    .toArray()
    .map((r) => r.issue);
}

/**
 * 関門の入力に読む、済んでいない Issue の控え（除く Issue のほか）。作り直しの途中の PR が指す待ちは、見直さず起動もしないので
 * 読まない（空きに入ると数えると、後ろの待ちをふさぐ）
 */
export type GateRow = Pick<
  IssueRow,
  | "issue"
  | "turn"
  | "waiting_since"
  | "passed"
  | "phase"
  | "job"
  | "queue_rank"
  | "refine_lane"
  | "overlap_with"
  | "unreadable_since"
  | "owner_hold"
>;

export function gateRows(sql: PlanSql, except: number): GateRow[] {
  return sql
    .exec<GateRow>(
      `SELECT issue, turn, waiting_since, passed, phase, job, queue_rank, refine_lane, overlap_with, unreadable_since, owner_hold FROM plan_issues
       WHERE turn != 'done' AND issue != ? AND NOT (turn = 'waiting' AND issue IN (
         SELECT j.value FROM remakes r, json_each(r.issues) j WHERE r.${UNDERWAY_SQL}))`,
      except,
    )
    .toArray();
}

export function autoPicksToday(sql: PlanSql, now: number): number {
  return (
    sql
      .exec<{ picks: number }>("SELECT picks FROM plan_auto_picks WHERE day = ?", autoPickDay(now))
      .toArray()[0]?.picks ?? 0
  );
}

export function countAutoPick(sql: PlanSql, now: number): void {
  const day = autoPickDay(now);
  sql.exec("DELETE FROM plan_auto_picks WHERE day < ?", day);
  sql.exec(
    `INSERT INTO plan_auto_picks (day, picks) VALUES (?, 1)
     ON CONFLICT (day) DO UPDATE SET picks = picks + 1`,
    day,
  );
}

export function readsThisHour(sql: PlanSql, now: number): number {
  const hour = hourOf(now);
  sql.exec("DELETE FROM plan_reads WHERE hour < ?", hour);
  return (
    sql.exec<{ calls: number }>("SELECT calls FROM plan_reads WHERE hour = ?", hour).toArray()[0]
      ?.calls ?? 0
  );
}

export function countReads(sql: PlanSql, now: number, calls: number): void {
  sql.exec(
    `INSERT INTO plan_reads (hour, calls) VALUES (?, ?)
     ON CONFLICT (hour) DO UPDATE SET calls = calls + excluded.calls`,
    hourOf(now),
    calls,
  );
}

/** 控えている、見直しが動き出す時刻 */
export const STOPPED_KEY = "plan.stoppedUntil";

/**
 * 見直しが全部止まっている時刻（止まっていなければ null）を控え、D1 に書き直すなら true。止まっている間に何度も書かない。
 * 過ぎた時刻は、読む側が捨てるので消さない
 */
export function stopChanged(kv: SyncKvStorage, until: number | null, now: number): boolean {
  const before = kv.get<number | null>(STOPPED_KEY) ?? null;
  if (until === null ? before === null || before <= now : until === before) return false;
  kv.put(STOPPED_KEY, until);
  return true;
}

/** JSON の配列の文字列（壊れていれば null） */
export function parseList<T extends string | number>(raw: string | null): T[] | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? (value as T[]) : null;
  } catch {
    return null;
  }
}

/** 触るファイルの重なりを数える台帳と、数える時刻。easing: 待っている Issue ごとの、core/overlap.ts の easingFor */
export type TouchLedgers = {
  sql: PlanSql;
  pulls: PullLedger;
  now: number;
  easing: (waiting: number) => ReturnType<typeof easingFor>;
};

/** 動いている Issue（除く Issue のほか）と、開いている会話の PR の触るファイル（core/overlap.ts） */
export function liveTouches({ sql, pulls, now }: TouchLedgers, except: number): LiveTouch[] {
  const issues = sql
    .exec<{ issue: number; touch: string; phase: string | null; touch_full: number | null }>(
      "SELECT issue, touch, phase, touch_full FROM plan_issues WHERE touch_live = 1 AND touch IS NOT NULL AND issue != ?",
      except,
    )
    .toArray();
  const attended = pulls.openTouches().filter((p) => attendedCounts(p, now));
  return [
    ...issues.map((r) => ({ ...r, settled: settledTouch(r.phase, r.touch_full === 1) })),
    ...attended.map((p) => ({ issue: p.pr, touch: p.touch, attended: p.reach })),
  ].flatMap(({ issue, touch, ...kind }) => {
    const files = parseList<string>(touch);
    return files === null ? [] : [{ issue, files, ...kind }];
  });
}

/** 読めない行は、0 件でなく、不明と読む */
function findingsOf(raw: string | null): Pick<RunRow, "findings"> {
  const findings = parseList<NonNullable<RunRow["findings"]>[number]>(raw);
  return findings === null ? {} : { findings };
}

export function loadLedger(sql: PlanSql, issue: number): Ledger {
  const head = issueRow(sql, issue);
  const runs = sql
    .exec<RunTableRow>("SELECT * FROM plan_runs WHERE issue = ? ORDER BY run", issue)
    .toArray()
    .map((r): RunRow => ({
      run: r.run,
      job: r.job,
      owner: r.owner,
      pr: r.pr,
      sha: r.sha,
      requestedAt: r.requested_at,
      firedAt: r.fired_at,
      claimedAt: r.claimed_at,
      aliveAt: r.alive_at,
      end: r.end,
      endedAt: r.ended_at,
      madePr: r.made_pr,
      bodyOnly: r.body_only === 1,
      ...(r.conflict_only === null ? {} : { conflictOnly: r.conflict_only === 1 }),
      ...(r.passed_since === 1 ? { passedSince: true } : {}),
      ...(r.recalled === 1 ? { recalled: true } : {}),
      ...findingsOf(r.findings),
      ...stackOf(r),
    }));
  const waits = sql
    .exec<WaitTableRow>("SELECT * FROM plan_waits WHERE issue = ? ORDER BY seq", issue)
    .toArray()
    .map((w): WaitRow => ({
      reason: w.reason,
      since: w.since,
      labelWrittenAt: w.label_written_at,
      releasedAt: w.released_at,
      labelClearedAt: w.label_cleared_at,
      run: w.run,
      sha: w.sha,
      toldAt: w.told_at,
      answeredAt: w.answered_at,
      unfinished: w.unfinished === 1,
    }));
  const heads = sql
    .exec<{ pr: number; sha: string; first_seen_at: number }>(
      "SELECT pr, sha, first_seen_at FROM plan_heads WHERE issue = ?",
      issue,
    )
    .toArray()
    .map((h) => ({ pr: h.pr, sha: h.sha, firstSeenAt: h.first_seen_at }));
  const updateRequested = parseRequested(head?.update_key ?? null);
  return { issue, runs, waits, heads, closedAt: head?.closed_at ?? null, updateRequested };
}

function saveWaits(sql: PlanSql, { issue, waits }: Ledger): void {
  waits.forEach((w, seq) => {
    sql.exec(
      `INSERT INTO plan_waits (issue, seq, reason, since, label_written_at, released_at,
         label_cleared_at, run, sha, told_at, answered_at, unfinished)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      issue,
      seq,
      w.reason,
      w.since,
      w.labelWrittenAt,
      w.releasedAt,
      w.labelClearedAt,
      w.run,
      w.sha,
      w.toldAt,
      w.answeredAt ?? null,
      w.unfinished === true ? 1 : null,
    );
  });
}

const savedFindings = ({ findings }: RunRow): string | null =>
  findings === undefined ? null : JSON.stringify(findings);

const flagOf = (on: boolean | undefined): number | null => (on === true ? 1 : null);

/** 行は小さいので、差分を取らずに Issue の分を全部入れ直す */
export function saveLedger(sql: PlanSql, ledger: Ledger): void {
  const issue = ledger.issue;
  sql.exec("DELETE FROM plan_runs WHERE issue = ?", issue);
  sql.exec("DELETE FROM plan_waits WHERE issue = ?", issue);
  sql.exec("DELETE FROM plan_heads WHERE issue = ?", issue);
  for (const r of ledger.runs) {
    sql.exec(
      `INSERT INTO plan_runs (issue, run, job, owner, pr, sha, requested_at, fired_at, claimed_at,
         alive_at, end, ended_at, made_pr, body_only, conflict_only, passed_since, recalled, findings,
         below_issue, below_pr, below_branch, stack_linked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      issue,
      r.run,
      r.job,
      r.owner,
      r.pr,
      r.sha,
      r.requestedAt,
      r.firedAt,
      r.claimedAt,
      r.aliveAt,
      r.end,
      r.endedAt,
      r.madePr,
      flagOf(r.bodyOnly),
      r.conflictOnly === undefined ? null : Number(r.conflictOnly),
      flagOf(r.passedSince),
      flagOf(r.recalled),
      savedFindings(r),
      ...stackValues(r),
    );
  }
  saveWaits(sql, ledger);
  for (const h of ledger.heads) {
    sql.exec(
      "INSERT OR IGNORE INTO plan_heads (issue, pr, sha, first_seen_at) VALUES (?, ?, ?, ?)",
      issue,
      h.pr,
      h.sha,
      h.firstSeenAt,
    );
  }
  sql.exec(
    "UPDATE plan_issues SET closed_at = ?, update_key = COALESCE(?, update_key) WHERE issue = ?",
    ledger.closedAt,
    encodeRequested(ledger.updateRequested),
    issue,
  );
}

/**
 * 起動した直後に、始めたときの控えを置く。前の PR の残りは、新しい PR を作る回には引き継がない。自動の続き（continued）では控えを
 * 替えない（人が合図を付けたときから変わったかを比べるため）
 */
export function noteStart(
  sql: PlanSql,
  ledger: Ledger,
  fired: { job: Job } | undefined,
  seen: { body?: string | null; labels: readonly string[]; continued: boolean },
): void {
  if (fired === undefined) return;
  const start = startOf(ledger);
  if (start.opens || fired.job === "implement") {
    sql.exec("UPDATE plan_issues SET remaining = NULL WHERE issue = ?", ledger.issue);
  }
  if (seen.continued) return;
  if (start.opens || start.implements) {
    const { body = null, labels } = seen;
    const look = start.implements ? [body, JSON.stringify(labels)] : [null, null];
    const write = "UPDATE plan_issues SET started_body = ?, started_labels = ? WHERE issue = ?";
    sql.exec(write, ...look, ledger.issue);
  }
}

/** 受けた終わりの残りを置く。直しの回が何も送らなければ、実装の回が送った残りのまま */
export function noteRemaining(
  sql: PlanSql,
  issue: number,
  outcome: DoneOutcome,
  remaining: Remaining | null | undefined,
): void {
  if (remaining === undefined && outcome !== "pr-created") return;
  sql.exec(
    "UPDATE plan_issues SET remaining = ? WHERE issue = ?",
    remaining === undefined ? null : JSON.stringify(remaining),
    issue,
  );
}
