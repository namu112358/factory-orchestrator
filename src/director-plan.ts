/**
 * 指揮の決め方。今の姿を読んで決める形（Issue #136。docs/director.md）。
 * 指揮（src/director.ts）の中で動き、台帳（plan の Ledger をそのまま表にしたもの）を指揮の SQLite に持つ。
 *
 * 見直し: 合図（出来事・/claim・/done・生存・目覚まし・毎時の突き合わせ）を Issue ごとにまとめ（plan_pending）、
 * アラームで 1 回ずつ、GitHub の今の姿を読み（src/observe.ts の readObserved）、決め（core の planOne。関門を含む）、
 * 台帳を書き（core の applyPlan）、差分を今ある送る口（起動・ラベル・Ready・ステータス・Slack）に渡す。決めることと台帳の書き込みは、
 * 1 つのトランザクションの中で済ませる。判定は src/core/ に置き、ここには書かない。
 */
import type { FireRequest, LabelSync, ReadyRequest } from "./core/dispatch.ts";
import { LABELS } from "./core/labels.ts";
import { interactiveNote } from "./core/interactive-note.ts";
import {
  addingLeft,
  addingNow,
  encodeAdding,
  parseAdding,
  refinedLabels,
} from "./core/label-of.ts";
import {
  AI_DEADLINE_MS,
  MAX_FIRE_WAIT_MS,
  START_DEADLINE_MS,
  WRITTEN_LABELS,
} from "./core/rules.ts";
import { carryConflict, type Observed } from "./core/observe.ts";
import type { OwnerAnswer } from "./core/owner.ts";
import { combineOwner } from "./core/owner.ts";
import type { Ledger, Plan, RunEnd, RunRow, WaitReason, WaitRow } from "./core/plan.ts";
import { gateState, gateWork } from "./core/plan.ts";
import {
  alive,
  applyPlan,
  awaitingFire,
  conflictRecheck,
  claimed,
  finished,
  fireGaveUp,
  fired,
  lastRun,
  liftRuns,
  ownerOfRun,
  planOne,
  planSettings,
  readyCleared,
  type PlanSettings,
  type PlanVars,
  waiting,
} from "./core/plan-ledger.ts";
import type { SlotKind } from "./core/gate.ts";
import type { Limits } from "./core/ports.ts";
import type { DoneOutcome } from "./core/run.ts";
import type { RunEndKind } from "./core/runs.ts";
import { type HumanReason, type QueueStats, queueStats } from "./core/slack.ts";
import { initialState } from "./core/gate.ts";
import type { CurrentRun } from "./core/pulls.ts";
import type { Action, IssueState, Job, StatusLabel, Turn, Work } from "./core/types.ts";
import type { Naming } from "./core/naming.ts";
import { readObserved, type ObservedRead, type ReadEnv, type WriterAnswer } from "./observe.ts";
import { refineLimitOf } from "./ports.ts";

/** 読めなかった見直しを、やり直す回数の上限（超えたら記録して、毎時の突き合わせに任せる） */
export const MAX_READ_ATTEMPTS = 3;
/** 読めなかった見直しを、やり直すまでの間（回数ごとに延ばす） */
export const READ_RETRY_MS = 60_000;
/** 1 回のアラームで見直す Issue の数の上限（残りは次のアラーム） */
export const REVIEWS_PER_ALARM = 20;
/** 見直しを始めてから、終わらないまま（指揮が落ちた）もう一度見直すまでの間 */
export const TAKEN_LEASE_MS = 5 * 60_000;
/**
 * 土台が進んでから、開いた PR のある Issue を見直すまでの間（Issue #270）。GitHub は、土台が進んだ後の衝突（`mergeable`）を
 * 裏で計算し直すので、すぐに読むと計算中（衝突していないものとして読む）になりやすい
 */
export const BASE_MOVED_DELAY_MS = 60_000;
/** 送ったラベルの書き込みを、書き終えないまま、送り直すまでの間（写しが失われたとき） */
export const LABEL_RESEND_MS = 10 * 60_000;

/** 控え（views）に出す、済んだ Issue の数の上限（見直した新しい順。Issue #309） */
export const VIEW_DONE_LIMIT = 20;

const HOUR_MS = 3_600_000;

/**
 * 見直しの記録（D1 の plan_shadow に engine = plan で残す）。影（Issue #154 で消した）だけが使っていた列（turn・work・passed・
 * rule_phase・agree）は書かない（NULL。列は残す）
 */
export type PlanReviewRecord = {
  kind: "plan-review";
  id: string;
  issue: number;
  at: number;
  cause: string;
  outcome: ObservedRead["outcome"];
  detail: string | null;
  calls: number;
  phase: string | null;
  wait: string | null;
  job: string | null;
  actions: string | null;
  nextAt: number | null;
  run: number | null;
  statusName: string | null;
  statusCategory: string | null;
  wantCategory: string | null;
  statusDiffers: number | null;
  /** GitHub を読み始めてから読み終えるまで（ミリ秒。読めなかったときも測る） */
  readMs: number;
  /** GitHub を読み始めてから、この記録を作るまで（ミリ秒。D1 への書き込みは入らない） */
  totalMs: number;
};

/** 見直しの時間を測るための値（review() の初めの時刻と、読むのにかかった時間） */
type ReviewTiming = { started: number; readMs: number };

/** 回の終わり（D1 の runs の end_kind に書く） */
export type RunEndRecord = {
  kind: "run-end";
  issue: number;
  run: number;
  end: RunEndKind;
  at: number;
};

/** 指揮の記録のうち、plan が積むもの（形は src/director.ts の OutboxRecord） */
export type PlanOutbox =
  | PlanReviewRecord
  | RunEndRecord
  | {
      kind: "approval-enter";
      id: string;
      issue: number;
      pr: number | null;
      sha: string | null;
      from: Turn;
      reason: string;
      at: number;
    }
  | { kind: "approval-leave"; id: string; to: Turn; reason: string; at: number }
  | {
      kind: "action";
      id: string;
      action: Action;
      reason: string;
      deliveryId: string | null;
      at: number;
      processedAt?: number;
      shadow?: boolean;
      owner?: string | null;
    }
  | {
      kind: "transition";
      id: string;
      issue: number;
      from: Turn;
      to: Turn;
      reason: string;
      run: number;
      deliveryId: string | null;
      at: number;
      processedAt?: number;
      work?: Work;
    };

/** 指揮から借りるもの */
export type PlanHost = {
  /** SQLite の口（指揮の数える包み。読み書きの行を数える。Issue #285） */
  sql: Pick<SqlStorage, "exec">;
  env(): Env;
  now(): number;
  transaction<T>(fn: () => T): T;
  enqueue(record: PlanOutbox): void;
  shadow(): boolean;
  limits(): Limits;
  naming(): Naming;
  nextLabelSeq(issue: number): number;
  currentOwner(issue: number): string | null;
  runOwner(issue: number): string | null;
  fixRunOwner(issue: number): string | null;
  /** その仕事の起動を待たせるなら、口が空くいちばん早い時刻（Issue #238。待たせないなら null） */
  fireHold(issue: number, job: Job, now: number): number | null;
  knownRefs(issue: number): string[];
  /** その Issue で前に使った回の番号のいちばん大きいもの（台帳を作るとき、起動する回をこれより上にする） */
  runFloor(issue: number): number;
  enterHuman(issue: number, why: HumanReason | null, now: number): void;
  /**
   * 回が、取る知らせの来ないまま期限切れで終わった（Issue #308。起動した口のアカウントを休ませるかを決める。
   * 無ければ何もしない）
   */
  unclaimedExpired?(issue: number, run: number, now: number): void;
  githubFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  /** レビューの書き手の書き込みの権限（Issue #216。覚え → 無ければ GitHub に聞く。asked は GitHub に聞いたか） */
  isWriter(login: string): Promise<WriterAnswer>;
};

/** Issue ごとの見直しの答えの控え（決めるのには使わない。関門のほかの Issue の数え・GET /state・テストが読む） */
export type PlanView = {
  issue: number;
  phase: string | null;
  wait: string | null;
  job: Job | null;
  /** 動いている（終わっていない）回の番号（無ければ null） */
  run: number | null;
  turn: Turn;
  /**
   * 関門で数える枠の種類（Issue #204）。待ち・作業中（AI の番と、Approve 待ちでない外の番）の Issue だけ。
   * refine: リファインメントの枠・implement: 実装の枠。ほかは null
   */
  slot: SlotKind | null;
  nextAt: number | null;
  reviewedAt: number | null;
};

type IssueRow = {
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
  status_key: string | null;
  ready_key: string | null;
  mode_add: string | null;
  note_run: number | null;
  approval_id: string | null;
  labels_at: number | null;
  conflict_sha: string | null;
  conflict_rechecks: number;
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
};

type WaitTableRow = {
  reason: WaitReason;
  since: number;
  label_written_at: number | null;
  released_at: number | null;
  label_cleared_at: number | null;
  run: number | null;
  sha: string | null;
  told_at: number | null;
};

/** 人待ちの理由から、Slack の知らせの理由（人が止めたものは知らせない。人が自分で止めたため） */
const HUMAN_OF_WAIT: Readonly<Record<WaitReason, HumanReason | null>> = {
  answer: "answer",
  "routine-failed": "help",
  expired: "expired",
  "fire-failed": "fire",
  "check-halted": "help",
  "fix-limit": "help",
  "ready-failed": "help",
  "pr-closed": "pr-closed",
  human: null,
  missing: "missing",
  "pr-missing": "help",
  reopened: "reopened",
  "pr-merged": "pr-merged",
};

/** 回の終わり方から、D1 の runs の end_kind（止めた回は、人の操作で先へ進んだ回として superseded） */
const END_KIND: Readonly<Record<"expired" | "fire-failed" | "stopped", RunEndKind>> = {
  expired: "expired",
  "fire-failed": "fire-failed",
  stopped: "superseded",
};

/** 番の名前の仕事（関門と移りの記録のため） */
const workOf = (p: Plan, ledger: Ledger): Work => {
  const j = p.job ?? ledger.runs.at(-1)?.job ?? "implement";
  return j === "rereview" ? "fix" : j;
};

const occupies = (turn: Turn, passed: boolean) => turn === "ai" || (turn === "outside" && !passed);

export class PlanEngine {
  private readonly host: PlanHost;

  constructor(host: PlanHost) {
    this.host = host;
  }

  private get sql(): Pick<SqlStorage, "exec"> {
    return this.host.sql;
  }

  /** 台帳の表を作る（指揮を作るたび。今ある表は変えない） */
  init(): void {
    this.sql.exec(`
      -- Issue ごとの台帳の頭（仕事のまとまりの終わり closed_at）と、見直しの答えの控え（決めるのには使わない）。
      -- run_floor: 台帳を作った時に、その Issue で前に使っていた回の番号（起動する回をこれより上にする）。
      -- turn・waiting_since・passed: 関門で数える番（待ちの順は、待ちに入った時刻を持つ。#125 と同じ決め方）。
      -- labels_key・labels_seq・status_key・ready_key: 送ったばかりの書き込み（同じ書き込みを 2 度送らない）。
      -- mode_add: 整えの回の終わり（/done の refined・refined-interactive）で 1 度だけ書くラベル（status:ready と進め方。
      -- カンマでつなぐ。前の版の 1 つだけの値も読める。書き終えるか、今の姿にあれば、そのラベルを消す。Issue #353）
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
      -- 時間帯ごとに GitHub を読んだ回数
      CREATE TABLE IF NOT EXISTS plan_reads (hour INTEGER PRIMARY KEY, calls INTEGER NOT NULL);
    `);
    // approval_id: Approve 待ちの入りの ID（D1 の approval_waits の行。入るたびに作り、出たら消す）
    const columns = this.sql.exec("SELECT * FROM plan_issues LIMIT 0").columnNames;
    if (!columns.includes("approval_id")) {
      this.sql.exec("ALTER TABLE plan_issues ADD COLUMN approval_id TEXT");
    }
    // labels_at: ラベルの書き込みを送った時刻（書き終えないまま LABEL_RESEND_MS を過ぎたら、送り直す）
    if (!columns.includes("labels_at")) {
      this.sql.exec("ALTER TABLE plan_issues ADD COLUMN labels_at INTEGER");
    }
    // conflict_sha: 前の見直しで土台との衝突を読んだ頭の commit（衝突していないと読んだら NULL）・conflict_rechecks: 衝突が計算中で
    // 続けて読み直した回数（Issue #270）
    if (!columns.includes("conflict_sha")) {
      this.sql.exec("ALTER TABLE plan_issues ADD COLUMN conflict_sha TEXT");
    }
    if (!columns.includes("conflict_rechecks")) {
      this.sql.exec(
        "ALTER TABLE plan_issues ADD COLUMN conflict_rechecks INTEGER NOT NULL DEFAULT 0",
      );
    }
    // note_run: refined-interactive を受けた回（決まった文のコメントを 1 回書くまで残す。Issue #332）
    if (!columns.includes("note_run")) {
      this.sql.exec("ALTER TABLE plan_issues ADD COLUMN note_run INTEGER");
    }
    // taken: 見直しを始めた（読み終えて決めるまで行を残す。途中で落ちても、TAKEN_LEASE_MS 後にもう一度見直す）。
    // 見直しの間に届いた合図は 0 に戻し、見直しの後も行を残す（次の 1 回）
    const pending = this.sql.exec("SELECT * FROM plan_pending LIMIT 0").columnNames;
    if (!pending.includes("taken")) {
      this.sql.exec("ALTER TABLE plan_pending ADD COLUMN taken INTEGER NOT NULL DEFAULT 0");
    }
    // 控え（views。GET /state・GET /board）が、済んだ Issue を全部は読まないための部分索引（Issue #309）。
    // 済んでいない Issue は番号の順に、済んだ Issue は見直した新しい順に、その行だけを読む
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS plan_issues_open ON plan_issues (issue) WHERE turn != 'done';
      CREATE INDEX IF NOT EXISTS plan_issues_done ON plan_issues (reviewed_at) WHERE turn = 'done';
    `);
  }

  settings(): PlanSettings {
    return planSettings(this.host.env() as unknown as PlanVars);
  }

  // ---- 台帳 ----

  private issueRow(issue: number): IssueRow | null {
    return (
      this.sql.exec<IssueRow>("SELECT * FROM plan_issues WHERE issue = ?", issue).toArray()[0] ??
      null
    );
  }

  /**
   * Issue の台帳が無ければ、空の台帳を作る。起動する回は、その Issue で前に使った回の番号（起動の依頼・取った記録）より上にする
   */
  ensure(issue: number): IssueRow {
    const found = this.issueRow(issue);
    if (found) return found;
    this.sql.exec(
      "INSERT INTO plan_issues (issue, closed_at, run_floor) VALUES (?, NULL, ?)",
      issue,
      this.host.runFloor(issue),
    );
    return this.issueRow(issue) as IssueRow;
  }

  load(issue: number): Ledger {
    const head = this.issueRow(issue);
    const runs = this.sql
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
      }));
    const waits = this.sql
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
      }));
    const heads = this.sql
      .exec<{ pr: number; sha: string; first_seen_at: number }>(
        "SELECT pr, sha, first_seen_at FROM plan_heads WHERE issue = ?",
        issue,
      )
      .toArray()
      .map((h) => ({ pr: h.pr, sha: h.sha, firstSeenAt: h.first_seen_at }));
    return { issue, runs, waits, heads, closedAt: head?.closed_at ?? null };
  }

  /** 台帳を書き直す（Issue の分を全部。行は小さいので、差分を取らずに入れ直す） */
  save(ledger: Ledger): void {
    const issue = ledger.issue;
    this.sql.exec("DELETE FROM plan_runs WHERE issue = ?", issue);
    this.sql.exec("DELETE FROM plan_waits WHERE issue = ?", issue);
    this.sql.exec("DELETE FROM plan_heads WHERE issue = ?", issue);
    for (const r of ledger.runs) {
      this.sql.exec(
        `INSERT INTO plan_runs (issue, run, job, owner, pr, sha, requested_at, fired_at, claimed_at,
           alive_at, end, ended_at, made_pr) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
    }
    ledger.waits.forEach((w, seq) => {
      this.sql.exec(
        `INSERT INTO plan_waits (issue, seq, reason, since, label_written_at, released_at,
           label_cleared_at, run, sha, told_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
    });
    for (const h of ledger.heads) {
      this.sql.exec(
        "INSERT OR IGNORE INTO plan_heads (issue, pr, sha, first_seen_at) VALUES (?, ?, ?, ?)",
        issue,
        h.pr,
        h.sha,
        h.firstSeenAt,
      );
    }
    this.sql.exec("UPDATE plan_issues SET closed_at = ? WHERE issue = ?", ledger.closedAt, issue);
  }

  // ---- 合図 ----

  /**
   * この Issue を見直せ（合図）。同じ Issue の合図は 1 回の見直しにまとめる（最初の合図から coalesceMs 後。すでに待ちがあれば、
   * 早いほう）。urgent: 急ぐか（急がない見直しは、読む回数の上限を超えたら次の時間帯に回す）
   */
  signal(issue: number, cause: string, urgent: boolean, now: number, at?: number): void {
    if (issue <= 0) return;
    const due = at ?? now + this.settings().coalesceMs;
    this.sql.exec(
      `INSERT INTO plan_pending (issue, due_at, urgent, attempts, cause, taken) VALUES (?, ?, ?, 0, ?, 0)
       ON CONFLICT (issue) DO UPDATE SET due_at = MIN(plan_pending.due_at, excluded.due_at),
         urgent = MAX(plan_pending.urgent, excluded.urgent), taken = 0,
         cause = CASE WHEN plan_pending.cause = 'deadline' THEN excluded.cause ELSE plan_pending.cause END`,
      issue,
      due,
      urgent ? 1 : 0,
      cause,
    );
  }

  /** いちばん近い見直しの時刻（無ければ null） */
  nextDue(): number | null {
    return this.sql.exec<{ at: number | null }>("SELECT MIN(due_at) AS at FROM plan_pending").one()
      .at;
  }

  /**
   * 毎時の突き合わせ: 台帳に終わっていない回・解いていない人待ちがある Issue、前の見直しで係が進めている状態（終わり・人が
   * 進めている、のほか。レビュー待ち・Approve 待ちなど。マージ・閉じたの Webhook が落ちても拾う）だった Issue と、渡された Issue
   * （開いていて合図のラベルがある）を、急がない見直しに積む。積んだ数を返す
   */
  sweep(issues: readonly number[], now: number): number {
    const open = this.sql
      .exec<{ issue: number }>(
        `SELECT DISTINCT r.issue FROM plan_runs r JOIN plan_issues i ON i.issue = r.issue
         WHERE r.end IS NULL AND r.requested_at > COALESCE(i.closed_at, -1)
         UNION SELECT DISTINCT w.issue FROM plan_waits w JOIN plan_issues i ON i.issue = w.issue
         WHERE w.released_at IS NULL AND w.since > COALESCE(i.closed_at, -1)
         UNION SELECT issue FROM plan_issues WHERE phase IS NULL OR phase NOT IN ('done', 'human-driven')`,
      )
      .toArray()
      .map((r) => r.issue);
    const all = [...new Set([...open, ...issues])].filter((n) => n > 0);
    for (const issue of all) this.signal(issue, "reconcile", false, now, now);
    return all.length;
  }

  /**
   * 土台のブランチが進んだ（Issue #270）: 開いた PR のある Issue（前の見直しでレビュー待ち・Approve 待ち）を、急がない見直しに
   * 積む。PR の無い Issue・直しの待ちや人待ちの Issue は積まない。合図は Issue ごとに 1 行にまとまる（signal）ので、同じマージの
   * 出来事（PR のマージと土台への送り）や、続いたマージが何度届いても、見直しは Issue ごとに 1 回。GitHub が衝突を計算し終える
   * のを待つため、BASE_MOVED_DELAY_MS 後に見直す。積んだ数を返す
   */
  baseMoved(now: number): number {
    const issues = this.sql
      .exec<{ issue: number }>(
        "SELECT issue FROM plan_issues WHERE phase IN ('review-wait', 'approve-wait') ORDER BY issue",
      )
      .toArray()
      .map((r) => r.issue);
    for (const issue of issues)
      this.signal(issue, "base-moved", false, now, now + BASE_MOVED_DELAY_MS);
    return issues.length;
  }

  // ---- 見直し ----

  private readsThisHour(now: number): number {
    const hour = Math.floor(now / HOUR_MS);
    this.sql.exec("DELETE FROM plan_reads WHERE hour < ?", hour);
    return (
      this.sql
        .exec<{ calls: number }>("SELECT calls FROM plan_reads WHERE hour = ?", hour)
        .toArray()[0]?.calls ?? 0
    );
  }

  /**
   * この 1 時間（時刻の時間帯）の GitHub の読みの回数と上限（盤面が読む。Issue #172）。数えは見直しが plan_reads に足したもの。
   * 読むだけで、古い時間帯の行は消さない
   */
  readsInHour(now: number): { calls: number; limit: number } {
    const calls =
      this.sql
        .exec<{
          calls: number;
        }>("SELECT calls FROM plan_reads WHERE hour = ?", Math.floor(now / HOUR_MS))
        .toArray()[0]?.calls ?? 0;
    return { calls, limit: this.settings().readsPerHour };
  }

  private countReads(now: number, calls: number): void {
    this.sql.exec(
      `INSERT INTO plan_reads (hour, calls) VALUES (?, ?)
       ON CONFLICT (hour) DO UPDATE SET calls = calls + excluded.calls`,
      Math.floor(now / HOUR_MS),
      calls,
    );
  }

  /**
   * 時刻の来た見直しを流す（アラームから）。1 回に REVIEWS_PER_ALARM 本まで。読む回数の上限を超えたら、急がない見直しを
   * 次の時間帯に回す（急ぐ見直しは、上限の 2 倍で同じく回す）。見直した数を返す
   */
  async runDue(): Promise<number> {
    let done = 0;
    for (let i = 0; i < REVIEWS_PER_ALARM; i++) {
      const now = this.host.now();
      const row = this.host.transaction(() => {
        const due = this.sql
          .exec<{ issue: number; urgent: number; attempts: number; cause: string }>(
            `SELECT issue, urgent, attempts, cause FROM plan_pending WHERE due_at <= ?
             ORDER BY urgent DESC, due_at, issue LIMIT 1`,
            now,
          )
          .toArray()[0];
        if (!due) return null;
        const spent = this.readsThisHour(now);
        const limit = this.settings().readsPerHour;
        if (spent >= (due.urgent ? limit * 2 : limit)) {
          // 上限: 次の時間帯に回す（急がないものから。急ぐものも、上限の 2 倍で回す）
          const next = (Math.floor(now / HOUR_MS) + 1) * HOUR_MS;
          this.sql.exec(
            "UPDATE plan_pending SET due_at = ? WHERE issue = ? OR (urgent = 0 AND due_at <= ?)",
            next,
            due.issue,
            now,
          );
          return { skip: true as const };
        }
        // 見直しを始めた印を付ける（行は、決め終えてから消す。見直しの間に届いた合図は印を外し、次の 1 回にする）
        this.sql.exec(
          "UPDATE plan_pending SET taken = 1, due_at = ? WHERE issue = ?",
          now + TAKEN_LEASE_MS,
          due.issue,
        );
        return { skip: false as const, ...due };
      });
      if (row === null) break;
      if (row.skip) continue;
      await this.review(row.issue, row.cause, row.attempts, row.urgent === 1);
      done++;
    }
    return done;
  }

  /** 1 つの Issue を見直す: 読む → 決める → 台帳と差分を書く */
  async review(issue: number, cause: string, attempts = 0, urgent = true): Promise<void> {
    const env = this.host.env() as unknown as ReadEnv;
    const started = this.host.now();
    let read: ObservedRead;
    try {
      read = await readObserved(
        env,
        issue,
        this.host.naming(),
        (input, init) => this.host.githubFetch(input, init),
        {
          logins: [this.host.runOwner(issue)].flatMap((l) => (l === null ? [] : [l])),
          knownRefs: this.host.knownRefs(issue),
          isWriter: (login) => this.host.isWriter(login),
        },
      );
    } catch (error) {
      read = { outcome: "failed", detail: String(error), calls: 0, observed: null };
    }
    const now = this.host.now();
    const timing = { started, readMs: now - started };
    this.host.transaction(() => {
      this.countReads(now, read.calls);
      // 見直しの待ちを消す（見直しの間に合図が届いた行は残す）
      this.sql.exec("DELETE FROM plan_pending WHERE issue = ? AND taken = 1", issue);
      if (read.observed === null) {
        // 読めなかった: 何も決めず、少し後にもう一度見直す（上限を超えたら、記録して毎時の突き合わせに任せる）
        const again =
          (read.outcome === "failed" || read.outcome === "rate-limited") &&
          attempts + 1 < MAX_READ_ATTEMPTS;
        if (again) {
          this.sql.exec(
            `INSERT INTO plan_pending (issue, due_at, urgent, attempts, cause, taken) VALUES (?, ?, ?, ?, ?, 0)
             ON CONFLICT (issue) DO UPDATE SET due_at = MIN(plan_pending.due_at, excluded.due_at),
               attempts = MAX(plan_pending.attempts, excluded.attempts)`,
            issue,
            now + READ_RETRY_MS * (attempts + 1),
            urgent ? 1 : 0,
            attempts + 1,
            cause,
          );
        }
        this.host.enqueue(this.reviewRecord(issue, cause, read, null, null, now, timing));
        return;
      }
      this.decide(issue, read.observed, cause, read, now, timing);
    });
  }

  /** 決めて、台帳と差分を書く（トランザクションの中で呼ぶ） */
  private decide(
    issue: number,
    seen: Observed,
    cause: string,
    read: ObservedRead,
    now: number,
    timing: ReviewTiming,
  ): void {
    const head = this.ensure(issue);
    // 衝突が計算中なら、前の見直しで同じ頭に読んだ衝突を捨てない。計算中は少し後に読み直す（上限まで。Issue #270）
    const observed = carryConflict(seen, head.conflict_sha);
    const pull = seen.pull?.state === "open" ? seen.pull : null;
    const recheck = conflictRecheck(
      pull?.conflictPending === true,
      head.conflict_rechecks,
      now,
      this.settings().conflictRecheckMs,
    );
    const conflictSha =
      pull === null
        ? null
        : pull.conflictPending
          ? head.conflict_sha
          : pull.conflict
            ? pull.headSha
            : null;
    this.sql.exec(
      "UPDATE plan_issues SET conflict_sha = ?, conflict_rechecks = ? WHERE issue = ?",
      conflictSha,
      recheck.count,
      issue,
    );
    if (recheck.at !== null) this.signal(issue, "conflict-pending", true, now, recheck.at);
    const ledger = this.load(issue);
    const { others, owners } = this.gateInputs(issue, now);
    const waitingSince =
      head.turn === "waiting" && head.waiting_since !== null ? head.waiting_since : now;
    const settings = this.settings();
    // 整えの回の終わりで書くラベル（status:ready と進め方。1 度だけ。今の姿にあるものは書かない）。plan は、これを付いたものと
    // して決める（書き終える前の見直しでも、整えの後の待ちに進む。Issue #147・#353）
    const pending = addingLeft(parseAdding(head.mode_add), observed.labels);
    // 起動の口の残りが少なければ、リファインメントと実装を待たせ、口が空く時刻に見直す（Issue #238）
    const hold: { until: number | null } = { until: null };
    const held = (job: Job) => {
      hold.until = this.host.fireHold(issue, job, now);
      return hold.until !== null;
    };
    const p = liftRuns(
      planOne(
        ledger,
        observed,
        now,
        others,
        waitingSince,
        owners,
        this.limits(),
        { adding: pending },
        held,
      ),
      Math.max(head.run_floor, 0),
    );
    if (hold.until !== null) this.signal(issue, "fire-budget", true, now, hold.until);
    const fire = p.actions.find((a) => a.type === "fire");
    const owner = fire ? this.host.fixRunOwner(issue) : null;
    const next = applyPlan(ledger, p.actions, now, owner);
    this.save(next);

    const shadow = this.host.shadow();
    const reason = `plan:${p.phase}`;
    const send = (action: Action, extra: { owner?: string | null } = {}) =>
      this.host.enqueue({
        kind: "action",
        id: crypto.randomUUID(),
        action,
        reason,
        deliveryId: null,
        at: now,
        processedAt: now,
        shadow,
        ...extra,
      });
    let labelsKey: string | null = null;
    let labelsSeq = head.labels_seq;
    let statusKey: string | null = null;
    let readyKey: string | null = null;
    const labelWrite = p.actions.find((a) => a.type === "labels");
    const add: StatusLabel[] = labelWrite?.type === "labels" ? [...labelWrite.add] : [];
    const remove: StatusLabel[] =
      labelWrite?.type === "labels"
        ? (labelWrite.remove.filter((l) =>
            WRITTEN_LABELS.includes(l as StatusLabel),
          ) as StatusLabel[])
        : [];
    // 閉じた Issue には書かない（控えも捨てる）
    const adding = addingNow(p.phase, pending, observed.labels);
    for (const label of adding) if (!add.includes(label)) add.push(label);
    for (const a of p.actions) {
      switch (a.type) {
        case "fire":
          send({ type: "fire", issue, run: a.run, job: a.job }, { owner });
          break;
        case "ready": {
          readyKey = `${a.pr}:${a.sha}`;
          if (head.ready_key !== readyKey) send({ type: "ready", issue, pr: a.pr, sha: a.sha });
          break;
        }
        case "status":
          if (!settings.writeStatus) break;
          statusKey = a.name;
          if (head.status_key !== statusKey) send({ type: "status", issue, name: a.name });
          break;
        case "end-run":
          // 取る知らせの来ない期限切れ（起動はできた回）は、起動した口のアカウントの休みの材料（Issue #308）
          if (a.end === "expired") {
            const r = ledger.runs.find((x) => x.run === a.run);
            if (r !== undefined && r.firedAt !== null && r.claimedAt === null) {
              this.host.unclaimedExpired?.(issue, a.run, now);
            }
          }
          this.host.enqueue({
            kind: "run-end",
            issue,
            run: a.run,
            end: END_KIND[a.end],
            at: a.at,
          });
          break;
        case "wait":
          this.host.enterHuman(issue, HUMAN_OF_WAIT[a.reason], now);
          break;
        default:
          break;
      }
    }
    if (add.length > 0 || remove.length > 0) {
      labelsKey = JSON.stringify({ add: add.toSorted(), remove: remove.toSorted() });
      if (head.labels_key !== labelsKey || !this.labelPending(issue, head, now)) {
        labelsSeq = this.host.nextLabelSeq(issue);
        send({ type: "label", issue, add, remove, seq: labelsSeq });
        this.sql.exec("UPDATE plan_issues SET labels_at = ? WHERE issue = ?", now, issue);
      }
    }
    // refined-interactive の決まった文のコメント（その回に 1 回だけ。送ったら印を消す。影でも書くはずだった中身を残す。Issue #332）
    const noteAction: Action | null =
      head.note_run === null
        ? null
        : { type: "comment", issue, run: head.note_run, body: interactiveNote(head.note_run) };
    if (noteAction !== null) {
      send(noteAction);
      this.sql.exec("UPDATE plan_issues SET note_run = NULL WHERE issue = ?", issue);
    }
    if (!waiting(next)) this.sql.exec("DELETE FROM human_entries WHERE issue = ?", issue);

    // 関門で数える番と、移りの記録
    const turn: Turn = fire ? "ai" : gateState(p, next).turn;
    const passed = p.phase === "approve-wait";
    const lastRunNo = lastRun(next);
    if (turn !== head.turn) {
      this.host.enqueue({
        kind: "transition",
        id: crypto.randomUUID(),
        issue,
        from: head.turn,
        to: turn,
        reason,
        run: lastRunNo,
        deliveryId: null,
        at: now,
        processedAt: now,
        work: workOf(p, next),
      });
    }
    this.sql.exec(
      `UPDATE plan_issues SET phase = ?, wait = ?, job = ?, next_at = ?, reviewed_at = ?, turn = ?,
         waiting_since = ?, passed = ?, phase_since = CASE WHEN phase = ? THEN phase_since ELSE ? END,
         labels_key = ?, labels_seq = ?, status_key = ?, ready_key = ?, mode_add = ?
       WHERE issue = ?`,
      p.phase,
      p.wait,
      p.job,
      p.nextAt,
      now,
      turn,
      turn === "waiting" ? waitingSince : null,
      passed ? 1 : 0,
      p.phase,
      now,
      labelsKey,
      labelsSeq,
      statusKey,
      readyKey,
      encodeAdding(adding),
      issue,
    );
    // Approve 待ちの入りと出（D1 の approval_waits）
    let approvalId = head.approval_id;
    if (passed && approvalId === null) {
      approvalId = crypto.randomUUID();
      const pull = observed.pull;
      this.host.enqueue({
        kind: "approval-enter",
        id: approvalId,
        issue,
        pr: pull?.number ?? null,
        sha: pull?.headSha ?? null,
        from: head.turn,
        reason,
        at: now,
      });
    } else if (!passed && approvalId !== null) {
      this.host.enqueue({ kind: "approval-leave", id: approvalId, to: turn, reason, at: now });
      approvalId = null;
    }
    this.sql.exec("UPDATE plan_issues SET approval_id = ? WHERE issue = ?", approvalId, issue);
    // 次に見直す時刻（期限）。起動を頼んだら、起動を待つ上限で見直す（起動できたら、取るまでの期限に早める）
    if (p.nextAt !== null) this.signal(issue, "deadline", true, now, p.nextAt);
    if (fire) this.signal(issue, "deadline", true, now, now + MAX_FIRE_WAIT_MS);
    // 枠が空いたら、待ちの Issue を見直す（関門を回す）。作業中のまま枠の種類が替わった（リファインメントが refined で終わり、
    // 同じ見直しで実装を起動した）ときも、リファインメントの枠が空くので見直す（Issue #204）
    const wasOccupying = occupies(head.turn, head.passed === 1);
    const isOccupying = occupies(turn, passed);
    const refineSlot = (x: { phase: string | null; job: Job | null }) => gateWork(x) === "refine";
    if (
      wasOccupying &&
      (!isOccupying || refineSlot(head) !== refineSlot({ phase: p.phase, job: fire?.job ?? p.job }))
    ) {
      const waitingIssues = this.sql
        .exec<{ issue: number }>(
          "SELECT issue FROM plan_issues WHERE turn = 'waiting' AND issue != ? ORDER BY waiting_since, issue",
          issue,
        )
        .toArray();
      for (const w of waitingIssues) this.signal(w.issue, "gate", true, now);
    }
    this.host.enqueue(
      this.reviewRecord(
        issue,
        cause,
        read,
        p,
        { turn, passed, next },
        now,
        timing,
        noteAction === null ? [] : [noteAction],
      ),
    );
  }

  /**
   * 前に送ったラベルの書き込みを、受け手がまだ書き終えていない（あきらめてもいない）か。送ってから LABEL_RESEND_MS を過ぎたら、
   * 写しが失われたとして、待っていないとする（送り直す）
   */
  private labelPending(issue: number, head: IssueRow, now: number): boolean {
    const seq = head.labels_seq;
    if (seq === null) return false;
    if (head.labels_at === null || now - head.labels_at >= LABEL_RESEND_MS) return false;
    const row = this.sql
      .exec<{ written_seq: number; gave_up_seq: number | null }>(
        "SELECT written_seq, gave_up_seq FROM labels WHERE issue = ?",
        issue,
      )
      .toArray()[0];
    if (!row) return false;
    return row.written_seq < seq && (row.gave_up_seq ?? 0) < seq;
  }

  /** 関門の枠の設定。リファインメントと実装の枠を分けて数える（Issue #204） */
  private limits(): Limits {
    return { ...this.host.limits(), refinePerOwner: refineLimitOf(this.host.env()) };
  }

  /**
   * 待ちの列と枠の数字（毎時のまとめ。Issue #193）。関門の入力と同じ行（plan_issues の番と枠の種類）・持ち主・枠の設定
   * （リファインメントの枠を分ける）で数える。Issue の番号は 1 からなので、0 を渡して、除く Issue を無しにする。起動の口の残りが
   * 少なくて待たせている待ちの Issue も、待ちの列にいるので数える（時刻を渡さない）
   */
  queueStats(): QueueStats {
    const { others, owners } = this.gateInputs(0, null);
    return queueStats(others, owners, this.limits());
  }

  /**
   * 関門の入力: ほかの Issue の番と枠の種類（前の見直しの控え）と、持ち主。起動の口の残りが少なくて待たせている待ちの Issue は、候補から外す（枠を取らせない。
   * 直しや、口に空きのあるほかの人の Issue を先に通す。Issue #238）。時刻が null なら外さない（数えるだけのとき）
   */
  private gateInputs(
    issue: number,
    now: number | null,
  ): {
    others: IssueState[];
    owners: Map<number, string | null>;
  } {
    const rows = this.sql
      .exec<{
        issue: number;
        turn: Turn;
        waiting_since: number | null;
        passed: number;
        phase: string | null;
        job: Job | null;
      }>(
        "SELECT issue, turn, waiting_since, passed, phase, job FROM plan_issues WHERE turn != 'done' AND issue != ?",
        issue,
      )
      .toArray()
      .filter(
        (r) =>
          r.turn !== "waiting" ||
          r.job === null ||
          now === null ||
          this.host.fireHold(r.issue, r.job, now) === null,
      );
    const others = rows.map((r): IssueState => ({
      ...initialState(r.issue),
      turn: r.turn,
      waitingSince: r.waiting_since,
      work: gateWork(r),
      passed: r.passed === 1,
    }));
    const owners = new Map<number, string | null>(
      others.map((s) => [
        s.issue,
        s.turn === "waiting" ? this.host.currentOwner(s.issue) : this.host.runOwner(s.issue),
      ]),
    );
    owners.set(issue, this.host.currentOwner(issue));
    return { others, owners };
  }

  private reviewRecord(
    issue: number,
    cause: string,
    read: ObservedRead,
    p: Plan | null,
    gate: { turn: Turn; passed: boolean; next: Ledger } | null,
    now: number,
    timing: ReviewTiming,
    extra: readonly Action[] = [],
  ): PlanReviewRecord {
    const statusAct = p?.actions.find((a) => a.type === "status");
    return {
      kind: "plan-review",
      id: crypto.randomUUID(),
      issue,
      at: now,
      cause,
      outcome: read.outcome,
      detail: read.detail,
      calls: read.calls,
      phase: p?.phase ?? null,
      wait: p?.wait ?? null,
      job: p?.job ?? null,
      actions: p === null ? null : JSON.stringify([...p.actions, ...extra]),
      nextAt: p?.nextAt ?? null,
      run: gate === null ? null : lastRun(gate.next),
      statusName: read.observed?.status?.name ?? null,
      statusCategory: read.observed?.status?.category ?? null,
      wantCategory:
        statusAct?.type === "status"
          ? statusAct.category
          : (read.observed?.status?.category ?? null),
      statusDiffers: p === null ? null : statusAct ? 1 : 0,
      readMs: timing.readMs,
      totalMs: this.host.now() - timing.started,
    };
  }

  // ---- GitHub から読めないこと（回の行に書いてから見直す） ----

  private update(issue: number, f: (l: Ledger) => Ledger): Ledger {
    this.ensure(issue);
    const before = this.load(issue);
    const after = f(before);
    if (after !== before) this.save(after);
    return after;
  }

  /**
   * 生存の知らせ。回の行の最後の生存を進め、期限だけの目覚ましを延ばす（GitHub を読まない・見直さない。人が止めたことは、
   * ラベルの Webhook と毎時の突き合わせの見直しで決め、降ろすのは /owner が stale を返すことで伝わる）
   */
  alive(issue: number, run: number, now: number): void {
    const ledger = this.update(issue, (l) => alive(l, run, now));
    // 目覚ましを延ばすのは、その回がいちばん新しい回で、取られていて、まだ終わっていないときだけ（古い回のセッションの生存では延ばさない）
    const row = ledger.runs.find((r) => r.run === run);
    if (!row || run !== lastRun(ledger) || row.end !== null || row.claimedAt === null) return;
    this.sql.exec(
      `UPDATE plan_pending SET due_at = MAX(due_at, ?)
       WHERE issue = ? AND cause = 'deadline' AND taken = 0`,
      now + AI_DEADLINE_MS,
      issue,
    );
  }

  /** その回の起動を待っているか（起動の受け手が /fire を呼ぶ前） */
  awaitingFire(r: FireRequest): boolean {
    if (!this.issueRow(r.issue)) return false;
    return awaitingFire(this.load(r.issue), r.run, r.job);
  }

  /** 起動した（/fire が受けた） */
  fired(r: FireRequest, at: number): void {
    this.update(r.issue, (l) => fired(l, r.run, r.job, at));
    // 取るまでの期限で見直す（取らなければ、plan が出し直す）
    this.signal(r.issue, "fired", true, at, at + START_DEADLINE_MS);
  }

  /** 起動をあきらめた: 回を起動の失敗で終え、見直す（plan が人待ちを決める）。終えたら true */
  fireGaveUp(r: FireRequest, now: number): boolean {
    const before = this.issueRow(r.issue) ? this.load(r.issue) : null;
    if (before === null || !awaitingFire(before, r.run, r.job)) return false;
    this.save(fireGaveUp(before, r.run, r.job, now));
    this.host.enqueue({ kind: "run-end", issue: r.issue, run: r.run, end: "fire-failed", at: now });
    this.signal(r.issue, "fire-failed", true, now);
    return true;
  }

  /** 回を取る（`/claim`）。取れたら仕事を返す（取った記録は指揮が claims に書く） */
  claim(issue: number, run: number, now: number): Job | null {
    this.ensure(issue);
    const got = claimed(this.load(issue), run, now);
    if (got === null) return null;
    this.save(got.ledger);
    this.signal(issue, "claim", true, now);
    return got.job;
  }

  /**
   * 終わりを受ける（`/done`）。stale: 回が無い・もう終わった・新しい回がある。整えの回の終わり（refined・refined-interactive）なら、
   * status:ready と進め方のラベル（refinedLabels）を 1 度だけ書く（次の見直しのラベルの書き込みに足す。Issue #353）
   */
  finish(issue: number, run: number, outcome: DoneOutcome, now: number): boolean {
    this.ensure(issue);
    const got = finished(this.load(issue), run, outcome, now);
    if (got.stale) return false;
    this.save(got.ledger);
    const adding = encodeAdding(refinedLabels(outcome));
    if (adding !== null) {
      this.sql.exec("UPDATE plan_issues SET mode_add = ? WHERE issue = ?", adding, issue);
    }
    if (outcome === "refined-interactive") {
      this.sql.exec("UPDATE plan_issues SET note_run = ? WHERE issue = ?", run, issue);
    }
    this.signal(issue, `done:${outcome}`, true, now);
    return true;
  }

  /** `/done` を受けられる回か（回があり、まだ終わらず、いちばん新しい回） */
  canFinish(issue: number, run: number): boolean {
    if (!this.issueRow(issue)) return false;
    const ledger = this.load(issue);
    const r = ledger.runs.find((x) => x.run === run);
    return !!r && r.end === null && run === lastRun(ledger);
  }

  /** いちばん新しい回（PR の版を積んだ回を決める。core/pulls.ts の revisionRun）。台帳に無ければ null */
  currentRun(issue: number): CurrentRun | null {
    if (!this.issueRow(issue)) return null;
    const ledger = this.load(issue);
    const last = lastRun(ledger);
    const r = ledger.runs.find((x) => x.run === last);
    return r
      ? { run: r.run, claimedAt: r.claimedAt, open: r.end === null, pushes: r.job !== "rereview" }
      : null;
  }

  /** 終わりを受けた回の仕事（`/done` が終わり方を確かめる。回が無ければ null） */
  jobOf(issue: number, run: number): Job | null {
    if (!this.issueRow(issue)) return null;
    return this.load(issue).runs.find((r) => r.run === run)?.job ?? null;
  }

  /**
   * PR を Ready にするのを受け手があきらめた: Ready の失敗の人待ちに入る（plan が理由のラベルを書き、頭の commit が替わるか
   * Ready になれば解く）。今が人待ちなら何もしない
   */
  readyFailed(r: ReadyRequest, now: number): void {
    this.ensure(r.issue);
    const ledger = this.load(r.issue);
    if (!waiting(ledger)) {
      this.save(
        applyPlan(
          ledger,
          [
            {
              type: "wait",
              issue: r.issue,
              reason: "ready-failed",
              labelWritten: false,
              run: null,
              sha: r.sha,
            },
          ],
          now,
        ),
      );
      this.host.enterHuman(r.issue, "help", now);
    }
    this.sql.exec("UPDATE plan_issues SET ready_key = NULL WHERE issue = ?", r.issue);
    this.signal(r.issue, "ready-failed", true, now);
  }

  /**
   * ラベルの写しを書き終えた: 人待ちの理由のラベルを書き終えた時刻・解いた後に外し終えた時刻を台帳に書き、見直す
   * （台帳 → ラベル → 書き終えた時刻、の順の最後）
   */
  labelWritten(sync: LabelSync, now: number): void {
    if (!this.issueRow(sync.issue)) return;
    const ledger = this.load(sync.issue);
    const kinds = (labels: readonly string[]) =>
      new Set(
        labels.flatMap((l) =>
          l === LABELS.answer ? ["answer"] : l === LABELS.help ? ["help"] : [],
        ),
      );
    const added = kinds(sync.add);
    const removed = kinds(sync.remove);
    const kindOf = (w: WaitRow) =>
      w.reason === "answer"
        ? "answer"
        : w.reason === "human" || w.reason === "missing"
          ? null
          : "help";
    const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
    const waits = ledger.waits.map((w) => {
      if (w.since <= opened) return w;
      const k = kindOf(w);
      if (k === null) return w;
      if (w.releasedAt === null && w.labelWrittenAt === null && added.has(k)) {
        return { ...w, labelWrittenAt: now };
      }
      // 理由のラベルを書く写しが、人待ちを解いた後に流れた（書く前に原因が消えた）: 付いたラベルは係の消し残しとして、
      // 外し終えていないことにする（次の見直しが外す。人が止めたと読まない）
      if (w.releasedAt !== null && w.labelWrittenAt === null && added.has(k)) {
        return { ...w, labelWrittenAt: now, labelClearedAt: null };
      }
      if (w.releasedAt !== null && w.labelClearedAt === null && removed.has(k)) {
        return { ...w, labelClearedAt: now };
      }
      return w;
    });
    // マージの後に status:ready を外し終えたら、ここで仕事のまとまりを閉じる（後で人が付け直したものは、新しい合図。Issue #155）
    const phase = this.issueRow(sync.issue)?.phase ?? null;
    this.save(readyCleared({ ...ledger, waits }, sync.remove, phase, now));
    // 整えの回の終わりで書くラベルを書き終えたら、控えから消す（後で人が外しても、付け直さない。Issue #353）
    const pending = parseAdding(this.issueRow(sync.issue)?.mode_add ?? null);
    const left = addingLeft(pending, sync.add);
    if (left.length !== pending.length) {
      this.sql.exec(
        "UPDATE plan_issues SET mode_add = ? WHERE issue = ?",
        encodeAdding(left),
        sync.issue,
      );
    }
    this.signal(sync.issue, "label-written", true, now);
  }

  // ---- 読む ----

  /** セッションが今取っている回（生存の知らせに Issue と回が無いとき） */
  sessionRun(sessionId: string): { issue: number; run: number } | null {
    const claim = this.sql
      .exec<{ issue: number; run: number }>(
        `SELECT issue, run FROM claims WHERE session_id = ? AND outcome IS NULL
         ORDER BY claimed_at DESC LIMIT 1`,
        sessionId,
      )
      .toArray()[0];
    if (!claim || !this.issueRow(claim.issue)) return null;
    return ownerOfRun({ run: claim.run, outcome: null }, this.load(claim.issue)) === "current"
      ? claim
      : null;
  }

  /** `/owner`: plan の台帳で、セッションがまだ回の持ち主か（止めた回は stale） */
  owner(sessionIds: readonly string[]): OwnerAnswer {
    return combineOwner(
      sessionIds.map((id) => {
        const claim =
          this.sql
            .exec<{ issue: number; run: number; outcome: string | null }>(
              `SELECT issue, run, outcome FROM claims WHERE session_id = ?
               ORDER BY claimed_at DESC, run DESC LIMIT 1`,
              id,
            )
            .toArray()[0] ?? null;
        if (!claim) return "unknown";
        return ownerOfRun(claim, this.issueRow(claim.issue) ? this.load(claim.issue) : null);
      }),
    );
  }

  /** 今の人待ちがあるか（Slack の知らせの受け手が、送る前に聞く） */
  waitingNow(issue: number): boolean {
    return this.issueRow(issue) !== null && waiting(this.load(issue));
  }

  /** Approve 待ちの Issue（毎時のまとめ）。入った古い順 */
  approvals(): { issue: number; pr: number | null; since: number }[] {
    return this.sql
      .exec<{ issue: number; since: number; pr: number | null }>(
        `SELECT i.issue, COALESCE(i.phase_since, i.reviewed_at, 0) AS since,
           (SELECT MAX(pr) FROM plan_heads h WHERE h.issue = i.issue) AS pr
         FROM plan_issues i WHERE i.phase = 'approve-wait' ORDER BY since, i.issue`,
      )
      .toArray();
  }

  /**
   * Issue ごとの見直しの答えの控え（番号の小さい順）。済んでいない Issue は全部、済んだ Issue（turn が done）は見直した
   * 新しい順に VIEW_DONE_LIMIT 件まで（読みの行を、済んだ Issue の数に比例させない。Issue #309）
   */
  views(): PlanView[] {
    const open = this.sql
      .exec<IssueRow>("SELECT * FROM plan_issues WHERE turn != 'done' ORDER BY issue")
      .toArray();
    const done = this.sql
      .exec<IssueRow>(
        "SELECT * FROM plan_issues WHERE turn = 'done' ORDER BY reviewed_at DESC LIMIT ?",
        VIEW_DONE_LIMIT,
      )
      .toArray();
    const rows = [...open, ...done].sort((a, b) => a.issue - b.issue);
    return rows.map((r) => {
      const active =
        this.sql
          .exec<{ run: number }>(
            "SELECT MAX(run) AS run FROM plan_runs WHERE issue = ? AND end IS NULL AND requested_at > ?",
            r.issue,
            r.closed_at ?? -1,
          )
          .one().run ?? null;
      return {
        issue: r.issue,
        phase: r.phase,
        wait: r.wait,
        job: r.job,
        run: active,
        turn: r.turn,
        slot:
          r.turn === "waiting" || occupies(r.turn, r.passed === 1)
            ? gateWork(r) === "refine"
              ? "refine"
              : "implement"
            : null,
        nextAt: r.next_at,
        reviewedAt: r.reviewed_at,
      };
    });
  }
}
