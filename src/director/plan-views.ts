import type { CheckResult, DoneCheck } from "../dispatch/claim-store.ts";
import type { FireRequest } from "../dispatch/core/dispatch.ts";
import type { FireWork } from "../dispatch/core/fire-budget.ts";
import { combineOwner, type OwnerAnswer } from "../dispatch/core/owner.ts";
import type { Limits } from "../dispatch/core/ports.ts";
import { type SlotKind, slotKindOf } from "../dispatch/core/slot.ts";
import type { Below } from "../dispatch/core/stack-target.ts";
import type { OwnerStore } from "../dispatch/owner-store.ts";
import type { AutoLine } from "../flow/core/flow.ts";
import type { Remaining } from "../flow/core/remaining.ts";
import type { IssueState, Job, RefineLane, Turn } from "../flow/core/types.ts";
import type { CurrentRun } from "../github/core/pulls.ts";
import { knownClosed } from "../github/pull-ledger.ts";
import { type QueueStats, queueStats } from "../slack/core/slack.ts";
import { gateWork, initialState } from "./core/gate.ts";
import { awaitingFire, heldByAi, lastRun, ownerOfRun, waiting } from "./core/plan-ledger.ts";
import { gateRetryMs, parseRequested } from "./core/requeue.ts";
import { carriedOf } from "./plan-continue.ts";
import {
  type GateRow,
  gateRows,
  issueRow,
  type IssueRow,
  loadLedger,
  type OwnerHold,
  parseList,
} from "./plan-store.ts";

/** 読むだけの口（src/director/plan.ts の PlanEngine が呼ぶ）。オーケストレーターの数える包みを受ける */
type PlanSql = Pick<SqlStorage, "exec">;

/** 関門の入力の持ち主と、起動を待たせるか（src/director/plan-host.ts の PlanHost の一部） */
type GateHost = {
  fireHold(issue: number, work: FireWork, now: number): number | null;
  owners(): Pick<OwnerStore, "currentOwner" | "runOwner">;
};

/** 控え（views）に出す済んだ Issue は、見直した新しい順にこの数まで */
const VIEW_DONE_LIMIT = 20;

/** 決めるのには使わない（関門のほかの Issue の数え・GET /state・テストが読む） */
export type PlanView = {
  issue: number;
  phase: string | null;
  wait: string | null;
  /** 今の状態に入った時刻 */
  phaseSince: number | null;
  job: Job | null;
  /** 終わっていない回 */
  run: number | null;
  turn: Turn;
  /** 待ち・作業中（AI の番と、Approve 待ちでない外の番）の Issue だけ。ほかは null */
  slot: SlotKind | null;
  nextAt: number | null;
  reviewedAt: number | null;
  /** 触るファイルが重なって、着手を止めている Issue（core/overlap.ts。止めていなければ null） */
  overlapWith: number[] | null;
  /** 前提の Issue が開いていて着手を止めたときの、開いている前提の数（止めていなければ 0） */
  blockedBy: number;
  /** 自動で拾える新しい Issue を、書いた人で拾わなかった理由（outside: 外の人・unverified: 確かめられなかった） */
  autoSkip: string | null;
  /** 枝の形に合わない人の PR が閉じる言葉でこの Issue を指すので、起動しなかったときの、その PR の番号（ほかは null） */
  linkedHold: number | null;
  /** 実装しない種類（flow.json の triage の exclude）なので着手を止めた */
  excluded: boolean;
  /** 担当者が決まるのを待って、起動を待たせている理由（待たせていなければ null） */
  ownerHold: OwnerHold | null;
  /** 門のチェックが付かず、今の PR を動かし直した回数と、次に動かし直す時刻（core/requeue.ts。していなければ null） */
  gateRetry: { tries: number; nextAt: number } | null;
  /** 分けた PR の残りを自動で続けず、人待ち pr-merged に入れた理由（core/continue-note.ts の HeldBack。ほかは null） */
  continueWait: string | null;
};

export const occupies = (turn: Turn, passed: boolean) =>
  turn === "ai" || (turn === "outside" && !passed);

type Queued = Pick<IssueRow, "refine_lane" | "queue_rank">;

export const queuedOf = (r: Queued): { lane?: RefineLane; rank?: number } => ({
  ...(r.refine_lane === null ? {} : { lane: r.refine_lane }),
  ...(r.queue_rank === null ? {} : { rank: r.queue_rank }),
});

type GateInputs = { others: IssueState[]; owners: Map<number, string | null> };

/** 控えの行を、関門が数える番と持ち主にする */
export function gateStates(host: GateHost, rows: readonly GateRow[]): GateInputs {
  const others = rows.map((r): IssueState => ({
    ...initialState(r.issue),
    turn: r.turn,
    waitingSince: r.waiting_since,
    work: gateWork(r),
    passed: r.passed === 1,
    ...queuedOf(r),
  }));
  const owners = new Map(
    others.map((s): [number, string | null] => [
      s.issue,
      s.turn === "waiting" ? host.owners().currentOwner(s.issue) : host.owners().runOwner(s.issue),
    ]),
  );
  return { others, owners };
}

/** 起動を待たせている・担当者が空の・重なりで止めている・GitHub で読めない待ちは、枠を取る候補に数えない（ほかの待ちをふさがない） */
function competes(host: GateHost, r: GateRow, now: number): boolean {
  if (r.unreadable_since !== null || r.owner_hold === "unassigned") return false;
  if (r.job === null) return true;
  if (r.overlap_with !== null) return false;
  return host.fireHold(r.issue, { job: r.job, ...queuedOf(r) }, now) === null;
}

/**
 * 関門の入力: ほかの Issue の番と枠の種類（前の見直しの控え）と、持ち主。起動の口の残りが少なくて待たせている待ちなどは、候補から外す（competes。枠を取らせない。
 * 直しや、口に空きのあるほかの人の Issue を先に通す）。時刻が null なら外さない（数えるだけのとき）
 */
export function gateInputs(
  sql: PlanSql,
  host: GateHost,
  issue: number,
  now: number | null,
): GateInputs {
  const rows = gateRows(sql, issue).filter(
    (r) => r.turn !== "waiting" || now === null || competes(host, r, now),
  );
  const { others, owners } = gateStates(host, rows);
  owners.set(issue, host.owners().currentOwner(issue));
  return { others, owners };
}

/**
 * 毎時のまとめ。関門の入力と同じ行・持ち主・枠の設定で数える。Issue の番号は 1 からなので、0 を渡して、除く Issue を
 * 無しにする。起動の口の残りが少なくて待たせている待ちの Issue も、待ちの列にいるので数える（時刻を渡さない）
 */
export function queueStatsOf(sql: PlanSql, host: GateHost, limits: Limits): QueueStats {
  const { others, owners } = gateInputs(sql, host, 0, null);
  const stats = queueStats(others, owners, limits);
  const overlapped = gateRows(sql, 0)
    .filter((r) => r.turn === "waiting" && r.overlap_with !== null)
    .map((r) => r.issue)
    .toSorted((a, b) => a - b);
  return overlapped.length > 0 ? { ...stats, overlapped } : stats;
}

export function awaitingFireOf(sql: PlanSql, r: FireRequest): boolean {
  if (!issueRow(sql, r.issue)) return false;
  return awaitingFire(loadLedger(sql, r.issue), r.run, r.job);
}

/** 回があり、まだ終わらず、いちばん新しい回 */
export function canFinishOf(sql: PlanSql, issue: number, run: number): boolean {
  if (!issueRow(sql, issue)) return false;
  const ledger = loadLedger(sql, issue);
  const r = ledger.runs.find((x) => x.run === run);
  return r?.end === null && run === lastRun(ledger);
}

export function currentRunOf(sql: PlanSql, issue: number): CurrentRun | null {
  if (!issueRow(sql, issue)) return null;
  const ledger = loadLedger(sql, issue);
  const last = lastRun(ledger);
  const r = ledger.runs.find((x) => x.run === last);
  return r
    ? { run: r.run, claimedAt: r.claimedAt, open: r.end === null, pushes: r.job !== "rereview" }
    : null;
}

export function jobOfRun(sql: PlanSql, issue: number, run: number): Job | null {
  if (!issueRow(sql, issue)) return null;
  return loadLedger(sql, issue).runs.find((r) => r.run === run)?.job ?? null;
}

/** 実装の回の積む相手（無ければ null） */
function belowOf(sql: PlanSql, { issue, run }: { issue: number; run: number }): Below | null {
  const r = loadLedger(sql, issue).runs.find((x) => x.run === run);
  return r?.job === "implement" ? (r.below ?? null) : null;
}

/**
 * 積む実装の回が始めるブランチ（積む相手が無ければ null）。下の層が閉じていれば、既定のブランチから始めさせる
 */
function stackBaseOf(sql: PlanSql, claim: { issue: number; run: number }): string | null {
  const below = belowOf(sql, claim);
  return below === null || knownClosed(sql, below.pr) ? null : below.branch;
}

export function sessionRunOf(
  sql: PlanSql,
  sessionId: string,
): { issue: number; run: number } | null {
  const claim = sql
    .exec<{ issue: number; run: number }>(
      `SELECT issue, run FROM claims WHERE session_id = ? AND outcome IS NULL
       ORDER BY claimed_at DESC LIMIT 1`,
      sessionId,
    )
    .toArray()[0];
  if (!claim || !issueRow(sql, claim.issue)) return null;
  return ownerOfRun({ run: claim.run, outcome: null }, loadLedger(sql, claim.issue)) === "current"
    ? claim
    : null;
}

/** 止めた回は stale */
export function ownerOf(sql: PlanSql, sessionIds: readonly string[]): OwnerAnswer {
  return combineOwner(
    sessionIds.map((id) => {
      const claim =
        sql
          .exec<{ issue: number; run: number; outcome: string | null }>(
            `SELECT issue, run, outcome FROM claims WHERE session_id = ?
             ORDER BY claimed_at DESC, run DESC LIMIT 1`,
            id,
          )
          .toArray()[0] ?? null;
      return claimOwnerOf(sql, claim);
    }),
  );
}

/** `/claim` で取った回（無ければ unknown）が、まだ今の回か */
function claimOwnerOf(
  sql: PlanSql,
  claim: { issue: number; run: number; outcome: string | null } | null,
): OwnerAnswer {
  if (!claim) return "unknown";
  return ownerOfRun(claim, issueRow(sql, claim.issue) ? loadLedger(sql, claim.issue) : null);
}

/** 取った回について、ClaimStore に渡す読み口。autoLine は `/claim` の答えの auto_scope に使う上限 */
export const claimViews = (sql: PlanSql) => ({
  claimOwner: (claim: Parameters<typeof claimOwnerOf>[1]): OwnerAnswer => claimOwnerOf(sql, claim),
  autoLine: (issue: number): AutoLine => issueRow(sql, issue)?.auto_line ?? "auto",
  carried: (issue: number): Remaining | null => carriedOf(issueRow(sql, issue)),
  stackBase: (claim: { issue: number; run: number }): string | null => stackBaseOf(sql, claim),
});

export function waitingNowOf(sql: PlanSql, issue: number): boolean {
  return issueRow(sql, issue) !== null && waiting(loadLedger(sql, issue));
}

/** 人待ちなら、その前に終えたいちばん新しい回。人待ちでなければ null */
export function waitingRunOf(sql: PlanSql, issue: number): number | null {
  return waitingNowOf(sql, issue) ? lastRun(loadLedger(sql, issue)) : null;
}

export const withAssessed = (sql: PlanSql, issue: number, checked: CheckResult): DoneCheck => ({
  ...checked,
  assessed: (issueRow(sql, issue)?.assessed_at ?? null) !== null,
});

export function heldByAiOf(sql: PlanSql, issue: number): boolean {
  const row = issueRow(sql, issue);
  return row !== null && heldByAi(loadLedger(sql, issue), row.phase);
}

/** 入った古い順 */
export function approvalsOf(sql: PlanSql): { issue: number; pr: number | null; since: number }[] {
  return sql
    .exec<{ issue: number; since: number; pr: number | null }>(
      `SELECT i.issue, COALESCE(i.phase_since, i.reviewed_at, 0) AS since,
         (SELECT MAX(pr) FROM plan_heads h WHERE h.issue = i.issue) AS pr
       FROM plan_issues i WHERE i.phase = 'approve-wait' ORDER BY since, i.issue`,
    )
    .toArray();
}

const heldBackOf = (row: IssueRow): string | null =>
  row.wait === "pr-merged" ? row.continue_wait : null;

function gateRetryOf(sql: PlanSql, row: IssueRow): PlanView["gateRetry"] {
  const last = parseRequested(row.update_key);
  if (last === null || last.tries === 0) return null;
  const pr = sql
    .exec<{ pr: number | null }>("SELECT MAX(pr) AS pr FROM plan_heads WHERE issue = ?", row.issue)
    .one().pr;
  return pr === last.pr ? { tries: last.tries, nextAt: last.at + gateRetryMs(last.tries) } : null;
}

/**
 * 番号の小さい順。済んでいない Issue は全部、済んだ Issue は見直した新しい順に VIEW_DONE_LIMIT 件まで（読みの行を、
 * 済んだ Issue の数に比例させない）
 */
export function viewsOf(sql: PlanSql): PlanView[] {
  const open = sql
    .exec<IssueRow>("SELECT * FROM plan_issues WHERE turn != 'done' ORDER BY issue")
    .toArray();
  const done = sql
    .exec<IssueRow>(
      "SELECT * FROM plan_issues WHERE turn = 'done' ORDER BY reviewed_at DESC LIMIT ?",
      VIEW_DONE_LIMIT,
    )
    .toArray();
  const rows = [...open, ...done].sort((a, b) => a.issue - b.issue);
  return rows.map((r) => {
    const active =
      sql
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
      phaseSince: r.phase_since,
      job: r.job,
      run: active,
      turn: r.turn,
      slot:
        r.turn === "waiting" || occupies(r.turn, r.passed === 1)
          ? slotKindOf({ work: gateWork(r), ...queuedOf(r) })
          : null,
      nextAt: r.next_at,
      reviewedAt: r.reviewed_at,
      overlapWith: r.turn === "waiting" ? parseList<number>(r.overlap_with) : null,
      blockedBy: r.blocked_by ?? 0,
      autoSkip: r.auto_skip ?? null,
      linkedHold: r.linked_hold ?? null,
      excluded: r.excluded === 1,
      ownerHold: r.owner_hold,
      gateRetry: gateRetryOf(sql, r),
      continueWait: heldBackOf(r),
    };
  });
}
