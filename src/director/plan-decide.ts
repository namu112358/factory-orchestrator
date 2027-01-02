import type { RunEndKind } from "../d1/core/runs.ts";
import { assessDiff, assessedLabels } from "../flow/core/assessment.ts";
import { WAIT_DEF } from "../flow/core/flow.ts";
import { byCodeUnit } from "../flow/core/order.ts";
import { MAX_FIRE_WAIT_MS } from "../flow/core/rules.ts";
import type { Action, Job, StatusLabel, Turn, Work, WrittenLabel } from "../flow/core/types.ts";
import { carryConflict, nextConflictSha } from "../github/core/carry-conflict.ts";
import type { Observed } from "../github/core/observe.ts";
import type { PrFact } from "../github/core/pulls.ts";
import type { ObservedRead } from "../github/observe.ts";
import { gateWork } from "./core/gate.ts";
import { addingLeft, encodeAdding, parseAdding } from "./core/label-of.ts";
import {
  applyPlan,
  conflictRecheck,
  lastRun,
  liftRuns,
  planOne,
  type Planned,
  type PlanSettings,
  waiting,
} from "./core/plan-ledger.ts";
import { gateState, type Ledger, type Plan, type PlanAction } from "./core/plan.ts";
import { forGates, pushesEmpty } from "./core/requeue.ts";
import { holdingOf } from "./merge-order-store.ts";
import { noteGates } from "./plan-gates.ts";
import type { PlanHost, PlanReviewRecord } from "./plan-host.ts";
import {
  dropSettled,
  labelChange,
  noteSignals,
  removesSignal,
  reopenAssessment,
} from "./plan-labels.ts";
import { lineNow, noteBody, noteFiredLine } from "./plan-line.ts";
import { noteOwnerHold, ownerHoldOf, waitOf } from "./plan-owner.ts";
import {
  laneKept,
  noteAutoPick,
  planLimits,
  refineSlot,
  startHold,
  type Wake,
  wakeWaiters,
} from "./plan-refine.ts";
import { type IssueRow, noteStart } from "./plan-store.ts";
import {
  noteClosed,
  noteRead,
  noteTouch,
  overlapHold,
  type OverlapHold,
  touchLedgers,
} from "./plan-touch.ts";
import { gateInputs, occupies } from "./plan-views.ts";

/** 写しが失われたときに、ラベルの書き込みを送り直すまでの間 */
const LABEL_RESEND_MS = 10 * 60_000;

type ReviewTiming = { started: number; readMs: number };
type ReviewMeta = { issue: number; cause: string; now: number; timing: ReviewTiming };
/** 決めた見直しの記録に足すもの（読めなかった見直しは null） */
type ReviewPlan = {
  p: Plan;
  gate: { turn: Turn; passed: boolean; next: Ledger };
  extra: readonly Action[];
};
type Send = (action: Action, extra?: { owner?: string | null }) => void;
type SendContext = {
  issue: number;
  head: IssueRow;
  ledger: Ledger;
  owner: string | null;
  now: number;
  send: Send;
};
/** 決めた番と、台帳を書き終えた後に書く口へ渡すもの */
type Decided = {
  issue: number;
  head: IssueRow;
  now: number;
  reason: string;
  p: Planned;
  next: Ledger;
  fire: Extract<PlanAction, { type: "fire" }> | undefined;
  turn: Turn;
  passed: boolean;
};
/** plan_issues に書く、送ったばかりの書き込みの印 */
type TurnMarks = {
  waitingSince: number;
  labelsKey: string | null;
  labelsSeq: number | null;
  readyKey: string | null;
  adding: StatusLabel[];
};

/** 止めた回は、人の操作で先へ進んだ回として superseded */
/** 自動で引き取った実装の回（pr-created）は、/done を受けていないので superseded として残す */
const END_KIND: Readonly<Record<"expired" | "fire-failed" | "stopped" | "pr-created", RunEndKind>> =
  {
    expired: "expired",
    "fire-failed": "fire-failed",
    stopped: "superseded",
    "pr-created": "superseded",
  };

/** 関門と移りの記録のため */
const workOf = (p: Plan, ledger: Ledger): Work =>
  gateWork({ phase: null, job: p.job ?? ledger.runs.at(-1)?.job ?? null });

/** 台帳にだけ書く動き（送り先が無い） */
type QuietType =
  | "bind-pr"
  | "close"
  | "field"
  | "gates-settled"
  | "label-cleared"
  | "labels"
  | "run-passed"
  | "see-head"
  | "stop-run"
  | "tell"
  | "unwait";
const QUIET: ReadonlySet<PlanAction["type"]> = new Set<QuietType>([
  "bind-pr",
  "close",
  "field",
  "gates-settled",
  "label-cleared",
  "labels",
  "run-passed",
  "see-head",
  "stop-run",
  "tell",
  "unwait",
]);
const sends = (a: PlanAction): a is Exclude<PlanAction, { type: QuietType }> => !QUIET.has(a.type);

function planDetail(plan: ReviewPlan | null) {
  if (plan === null) {
    return { phase: null, wait: null, job: null, actions: null, nextAt: null, run: null };
  }
  const { p, gate, extra } = plan;
  return {
    phase: p.phase,
    wait: p.wait,
    job: p.job,
    actions: JSON.stringify([...p.actions, ...extra]),
    nextAt: p.nextAt,
    run: lastRun(gate.next),
  };
}

/** 決めるのに使う台帳と合図の口（src/director/plan.ts の PlanEngine） */
type PlanLedgers = {
  settings(): PlanSettings;
  ensure(issue: number): IssueRow;
  load(issue: number): Ledger;
  save(ledger: Ledger): void;
  signal(issue: number, cause: string, urgent: boolean, now: number, at?: number): void;
};

/** 1 回の見直しで、読んだ今の姿から決め、台帳と控えを書き、差分を送る口に渡す */
export class PlanDecide {
  private readonly host: PlanHost;
  private readonly engine: PlanLedgers;

  constructor(host: PlanHost, engine: PlanLedgers) {
    this.host = host;
    this.engine = engine;
  }

  private get sql(): Pick<SqlStorage, "exec"> {
    return this.host.sql;
  }

  /** plan の動きのうち、送り先のあるものを送る。ready は、書いた印を返す */
  private sendActions(p: Plan, c: SendContext): string | null {
    const { issue, head, owner, send } = c;
    let readyKey: string | null = null;
    for (const a of p.actions) {
      if (!sends(a)) continue;
      switch (a.type) {
        case "fire": {
          send({ type: "fire", issue, run: a.run, job: a.job }, { owner });
          break;
        }
        case "ready": {
          readyKey = `${a.pr}:${a.sha}`;
          if (head.ready_key !== readyKey) {
            const runOwner = this.host.owners().runOwner(issue);
            const ready = { issue, pr: a.pr, sha: a.sha, owner: runOwner, review: a.review };
            send({ type: "ready", ...ready });
          }
          break;
        }
        // 台帳（update_key）に書いたので、plan は次の時刻まで出さない
        case "update-branch": {
          const how = { empty: pushesEmpty(a), gates: forGates(a) };
          send({ type: "update-branch", issue, pr: a.pr, sha: a.sha, ...how });
          break;
        }
        case "end-run": {
          this.endRun(a, c);
          break;
        }
        case "wait": {
          this.host.enterHuman(issue, WAIT_DEF[a.reason].slack, c.now);
          break;
        }
      }
    }
    return readyKey;
  }

  private endRun(a: Extract<PlanAction, { type: "end-run" }>, c: SendContext): void {
    const { issue, ledger, now } = c;
    // 取る知らせの来ない期限切れ（起動はできた回）は、起動した口のアカウントの休みの材料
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
  }

  /** トランザクションの中で呼ぶ */
  decide(read: ObservedRead, seen: Observed, meta: ReviewMeta): void {
    const { issue, now } = meta;
    const head = this.engine.ensure(issue);
    noteGates(this.sql, seen.pull, now);
    const observed = this.noteConflict(issue, seen, head, now);
    // 触るファイルが重なる仕事が動いていれば、実装を起動せず待たせる（動いている側が動かなくなったら、合図で見直す）
    const estimate = this.engine.settings().overlapGate ? (read.touch?.estimate ?? null) : null;
    const overlap = overlapHold(touchLedgers(this.host, now), issue, estimate);
    const assess = assessDiff(head.assess_labels, observed.labels);
    const labeled = { ...observed, labels: assessedLabels(observed.labels, assess) };
    const at = { issue, now, overlap };
    const { ledger, p, waitingSince, pending } = this.planIssue(at, labeled, head);
    const fire = p.actions.find((a) => a.type === "fire");
    const owner = fire ? this.host.owners().fixRunOwner(issue) : null;
    const next = applyPlan(ledger, p.actions, now, owner);
    this.engine.save(next);
    noteStart(this.sql, next, fire, labeled);
    const line = lineNow(this.sql, head, this.engine.settings(), observed);
    noteFiredLine(this.sql, { head, ledger, fire }, line);
    noteAutoPick(this.sql, p, now);

    const reason = `plan:${p.phase}`;
    const send = this.sender(reason, now);
    const marks = noteSignals(this.sql, head, observed.labels, { pending, fired: fire });
    const change = labelChange(p, { pending, assess, ...marks }, observed.labels);
    const c: SendContext = { issue, head, ledger, owner, now, send };
    const readyKey = this.sendActions(p, c);
    const labels = this.sendLabels(c, change);
    dropSettled(this.sql, head, p.phase, assess);
    reopenAssessment(this.sql, head, fire?.job, observed.labels);
    const noteAction = this.sendNote(c);
    if (!waiting(next)) this.sql.exec("DELETE FROM human_entries WHERE issue = ?", issue);

    // 関門で数える番と、移りの記録
    const gate = gateState(p, next);
    const turn: Turn = fire ? "ai" : gate.turn;
    const { passed } = gate;
    const d: Decided = { issue, head, now, reason, p, next, fire, turn, passed };
    this.recordTurn(d, { waitingSince, ...labels, readyKey, adding: change.adding });
    const touchSignals = {
      ask: (w: number) => this.engine.signal(w, "overlap", true, now),
      released: (free: readonly number[]) => this.wakeReleased(free, now),
    };
    noteTouch(touchLedgers(this.host, now), touchSignals, {
      issue,
      head,
      pull: observed.pull,
      touch: read.touch,
      decided: { phase: p.phase, job: p.job, fired: fire?.job, turn },
      overlapWith: overlap.overlapWith(),
    });
    this.noteApproval(d, observed);
    this.scheduleNext(d);
    this.host.enqueue(
      this.reviewRecord(read, meta, {
        p,
        gate: { turn, passed, next },
        extra: noteAction === null ? [] : [noteAction],
      }),
    );
  }

  /** 衝突が計算中なら、前の見直しで同じ頭に読んだ衝突を捨てない。計算中は少し後に読み直す（上限まで） */
  private noteConflict(issue: number, seen: Observed, head: IssueRow, now: number): Observed {
    const observed = carryConflict(seen, head.conflict_sha);
    const pull = seen.pull?.state === "open" ? seen.pull : null;
    const recheck = conflictRecheck(
      pull?.conflictPending === true,
      head.conflict_rechecks,
      now,
      this.engine.settings().conflictRecheckMs,
    );
    this.sql.exec(
      "UPDATE plan_issues SET conflict_sha = ?, conflict_rechecks = ? WHERE issue = ?",
      nextConflictSha(pull, head.conflict_sha),
      recheck.count,
      issue,
    );
    if (recheck.at !== null) this.engine.signal(issue, "conflict-pending", true, now, recheck.at);
    return observed;
  }

  private planIssue(
    { issue, now, overlap }: { issue: number; now: number; overlap: OverlapHold },
    observed: Observed,
    head: IssueRow,
  ): { ledger: Ledger; p: Planned; waitingSince: number; pending: StatusLabel[] } {
    const ledger = this.engine.load(issue);
    const { others, owners } = gateInputs(this.sql, this.host, issue, now);
    // 整えか調査の回の終わりで書くラベル（1 度だけ。今の姿にあるものは書かない）。plan は、これを付いたものとして決める
    // （書き終える前の見直しでも、整えの後の待ちに進む）
    const pending = addingLeft(parseAdding(head.mode_add), observed.labels);
    const ownerHold = ownerHoldOf(this.host, issue, observed, now);
    const holding = holdingOf(this.host, issue, observed.pull);
    const { waitingSince, slotless } = waitOf(head, ownerHold, now);
    const held = (first: Plan & { job: Job }) =>
      ownerHold === "unassigned" || overlap.held(first.job) || this.startHeld(first, now);
    const p = liftRuns(
      planOne(ledger, observed, now, {
        others,
        waitingSince,
        owners,
        limits: planLimits(this.host),
        options: {
          adding: pending,
          autoRefine: this.engine.settings().autoRefine,
          slotless,
          holding,
        },
        held,
      }),
      Math.max(head.run_floor, 0),
    );
    noteOwnerHold(this.sql, p, ownerHold);
    return { ledger, p, waitingSince, pending };
  }

  /** 1 日の上限か起動の口の残りで待たせるなら、空く時刻に見直す */
  private startHeld(first: Plan & { job: Job }, now: number): boolean {
    const { autoPickPerDay } = this.engine.settings();
    const hold = startHold({ sql: this.sql, host: this.host, autoPickPerDay, now }, first);
    if (hold === null) return false;
    this.engine.signal(first.issue, hold.cause, hold.urgent, now, hold.at);
    return true;
  }

  /** 触るファイルの重なりが解けた待ちのうち、空きに入るものだけを見直す */
  wakeReleased(free: readonly number[], now: number): void {
    this.wake({ cause: "overlap", now, only: (w) => free.includes(w) });
  }

  /** 決める前に、読んだ PR と読めない Issue の触るファイルを、台帳に合わせる */
  noteRead(issue: number, read: ObservedRead, now: number): void {
    noteRead(touchLedgers(this.host, now), issue, read, (free) => this.wakeReleased(free, now));
  }

  notePull(pull: PrFact, now: number): void {
    noteClosed(touchLedgers(this.host, now), pull, (free) => this.wakeReleased(free, now));
  }

  private wake(wake: Wake): void {
    wakeWaiters({ sql: this.sql, host: this.host, engine: this.engine }, wake);
  }

  private sender(reason: string, now: number): Send {
    const shadow = this.host.shadow();
    return (action, extra = {}) =>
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
  }

  private sendLabels(
    c: SendContext,
    { add, remove }: { add: WrittenLabel[]; remove: WrittenLabel[] },
  ): { labelsKey: string | null; labelsSeq: number | null } {
    const { issue, head, now, send } = c;
    let labelsKey: string | null = null;
    let labelsSeq = head.labels_seq;
    if (add.length > 0 || remove.length > 0) {
      labelsKey = JSON.stringify({
        add: add.toSorted(byCodeUnit),
        remove: remove.toSorted(byCodeUnit),
      });
      if (head.labels_key !== labelsKey || !this.labelPending(issue, head, now)) {
        labelsSeq = this.host.nextLabelSeq(issue);
        send({ type: "label", issue, add, remove, seq: labelsSeq });
        this.sql.exec("UPDATE plan_issues SET labels_at = ? WHERE issue = ?", now, issue);
      }
    } else if (removesSignal(head.labels_key)) {
      // 受け直しを待っている写しを、番号を進めて古くする（遅れて届くと、この後に人が付け直した合図や next:human を外す）
      this.host.nextLabelSeq(issue);
    }
    return { labelsKey, labelsSeq };
  }

  /** 整えか調査の回の終わりの決まった文のコメント（その回に 1 回だけ。送ったら印を消す） */
  private sendNote(c: SendContext): Action | null {
    const { issue, head, ledger, send } = c;
    const run = head.note_run;
    if (run === null) return null;
    const noteAction: Action = { type: "comment", issue, run, body: noteBody(head, ledger, run) };
    send(noteAction);
    this.sql.exec("UPDATE plan_issues SET note_run = NULL WHERE issue = ?", issue);
    return noteAction;
  }

  private recordTurn(d: Decided, marks: TurnMarks): void {
    const { issue, head, now, reason, p, next, turn, passed } = d;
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
    // 着手を止めた理由（GET /state に出す）
    const held = [p.blockedBy, p.excluded ? 1 : 0, p.autoSkip, p.linkedHold];
    this.sql.exec(
      `UPDATE plan_issues SET phase = ?, wait = ?, job = ?, next_at = ?, reviewed_at = ?, turn = ?,
         waiting_since = ?, passed = ?, phase_since = CASE WHEN phase = ? THEN phase_since ELSE ? END,
         labels_key = ?, labels_seq = ?, ready_key = ?, mode_add = ?, queue_rank = ?,
         blocked_by = ?, excluded = ?, auto_skip = ?, linked_hold = ?, refine_lane = ?
       WHERE issue = ?`,
      p.phase,
      p.wait,
      p.job,
      p.nextAt,
      now,
      turn,
      turn === "waiting" ? marks.waitingSince : null,
      passed ? 1 : 0,
      p.phase,
      now,
      marks.labelsKey,
      marks.labelsSeq,
      marks.readyKey,
      encodeAdding(marks.adding),
      p.rank,
      ...held,
      laneKept(head, p, turn),
      issue,
    );
  }

  /** Approve 待ちの入りと出（D1 の approval_waits） */
  private noteApproval(d: Decided, observed: Observed): void {
    const { issue, head, now, reason, turn } = d;
    const passed = d.p.phase === "approve-wait";
    let approvalId = head.approval_id;
    if (passed && approvalId === null) {
      approvalId = crypto.randomUUID();
      const observedPull = observed.pull;
      this.host.enqueue({
        kind: "approval-enter",
        id: approvalId,
        issue,
        pr: observedPull?.number ?? null,
        sha: observedPull?.headSha ?? null,
        from: head.turn,
        reason,
        at: now,
      });
    } else if (!passed && approvalId !== null) {
      this.host.enqueue({ kind: "approval-leave", id: approvalId, to: turn, reason, at: now });
      approvalId = null;
    }
    this.sql.exec("UPDATE plan_issues SET approval_id = ? WHERE issue = ?", approvalId, issue);
  }

  private scheduleNext(d: Decided): void {
    const { issue, head, now, p, fire, turn, passed } = d;
    // 次に見直す時刻（期限）。起動を頼んだら、起動を待つ上限で見直す（起動できたら、取るまでの期限に早める）
    if (p.nextAt !== null) this.engine.signal(issue, "deadline", true, now, p.nextAt);
    if (fire) this.engine.signal(issue, "deadline", true, now, now + MAX_FIRE_WAIT_MS);
    // 枠が空いたら、待ちの Issue を見直す（関門を回す）。作業中のまま枠の種類が替わった（リファインメントが refined で終わり、
    // 同じ見直しで実装を起動した）ときも、リファインメントの枠が空くので見直す
    const wasOccupying = occupies(head.turn, head.passed === 1);
    const isOccupying = occupies(turn, passed);
    const freed =
      wasOccupying &&
      (!isOccupying ||
        refineSlot(head) !== refineSlot({ phase: p.phase, job: fire?.job ?? p.job }));
    // 待ちを見直した後も、残る空きに入る待ちを選び直す（起こした待ちが始められないと、空きが残るため）
    if (freed) this.wake({ cause: "gate", now, only: (w) => w !== issue });
    else if (head.turn === "waiting") this.wake({ cause: "gate", now, reviewed: issue });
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

  reviewRecord(read: ObservedRead, meta: ReviewMeta, plan: ReviewPlan | null): PlanReviewRecord {
    const d = planDetail(plan);
    const status = read.observed?.status ?? null;
    return {
      kind: "plan-review",
      id: crypto.randomUUID(),
      issue: meta.issue,
      at: meta.now,
      cause: meta.cause,
      outcome: read.outcome,
      detail: read.detail,
      calls: read.calls,
      phase: d.phase,
      wait: d.wait,
      job: d.job,
      actions: d.actions,
      nextAt: d.nextAt,
      run: d.run,
      statusName: status?.name ?? null,
      statusCategory: status?.category ?? null,
      readMs: meta.timing.readMs,
      totalMs: this.host.now() - meta.timing.started,
    };
  }
}
