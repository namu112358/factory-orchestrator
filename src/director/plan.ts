/**
 * オーケストレーターの決め方（今の姿を読んで決める形。docs/design/director.md）。オーケストレーター（src/director/director.ts）の中で動き、台帳（plan の Ledger を
 * そのまま表にしたもの）をオーケストレーターの SQLite に持つ。
 *
 * 合図を Issue ごとにまとめ（plan_pending）、アラームで 1 回ずつ、今の姿を読み・決め・台帳を書き、差分を送る口に渡す。
 * 決めることと台帳の書き込みは、1 つのトランザクションの中で済ませる。
 */
import type { FireRequest, LabelSync, ReadyRequest } from "../dispatch/core/dispatch.ts";
import type { OwnerAnswer } from "../dispatch/core/owner.ts";
import type { DoneInput } from "../dispatch/core/run.ts";
import { limitOf } from "../flow/core/limits.ts";
import { AI_DEADLINE_MS, START_DEADLINE_MS } from "../flow/core/rules.ts";
import type { Job, TurnEvent } from "../flow/core/types.ts";
import type { SweepList } from "../github/core/issue-stamp.ts";
import type { CurrentRun, PrFact } from "../github/core/pulls.ts";
import type { RateLimit, TokenSource } from "../github/core/rate-limit.ts";
import type { ObservedRead } from "../github/observe.ts";
import { autoStageIn } from "../repository/auto-stage.ts";
import type { QueueStats } from "../slack/core/slack.ts";
import { addingLeft, encodeAdding, parseAdding, refinedLabels } from "./core/label-of.ts";
import {
  alive,
  answered,
  awaitingFire,
  claimed,
  finished,
  fireGaveUp,
  fired,
  lastRun,
  planSettings,
  readyCleared,
  refused,
  type PlanSettings,
  type PlanVars,
  waitsWritten,
} from "./core/plan-ledger.ts";
import type { Ledger } from "./core/plan.ts";
import { noteLeft, noteReviewed } from "./merge-order-store.ts";
import { PlanDecide } from "./plan-decide.ts";
import { type DraftSignal, signalDraftCheck } from "./plan-draft-check.ts";
import type { PlanHost } from "./plan-host.ts";
import {
  assessmentWritten,
  handBack,
  handOver,
  keepSignals,
  settleAssessment,
  signalsWritten,
} from "./plan-labels.ts";
import { PlanObserve } from "./plan-observe.ts";
import { type NextRead, PlanReads } from "./plan-reads.ts";
import { waitReady } from "./plan-ready.ts";
import { recallRun, skipReview } from "./plan-recall.ts";
import { limitsRaised, mayRejudge, planLimits, wakeHeld, wakeWaiters } from "./plan-refine.ts";
import {
  dropTaken,
  initPlanTables,
  issueRow,
  type IssueRow,
  issuesWithPull,
  loadLedger,
  noteRemaining,
  saveLedger,
  STOPPED_KEY,
  stopChanged,
} from "./plan-store.ts";
import { keepStamp, openIssues, type SweepCount, unchangedSince } from "./plan-sweep.ts";
import { wakeAt, wakeOnAlarm } from "./plan-touch.ts";
import { leaveQueue, MAX_READ_ATTEMPTS, noteReadable, requeueRead } from "./plan-unreadable.ts";
import {
  approvalsOf,
  awaitingFireOf,
  canFinishOf,
  currentRunOf,
  heldByAiOf,
  jobOfRun,
  ownerOf,
  type PlanView,
  queueStatsOf,
  sessionRunOf,
  viewsOf,
  waitingNowOf,
  waitingRunOf,
} from "./plan-views.ts";
import type { RemakeStore } from "./remake-store.ts";

export type { SweepCount, SweepList } from "./plan-sweep.ts";
export type { PlanView } from "./plan-views.ts";

/** 回数ごとに延ばす */
export const READ_RETRY_MS = 60_000;
/** 残りは次のアラーム */
const REVIEWS_PER_ALARM = limitOf("reviews-per-alarm");
/**
 * 1 回のアラームで GitHub を読む回数の目安。Workers の無料の枠は、1 回の呼び出しで外へ出せるのが 50 回までで、超えた見直しは
 * 読めずに落ちる。目安に届く前に始めた最後の見直しの分（ふつうは 7 回まで。ブランチの候補とレビューの書き手が多い Issue では
 * それより増える）と、GitHub App のトークンを作る 2 回を残して切り上げる（残りは次のアラーム）
 */
export const READS_PER_ALARM = limitOf("reads-per-alarm");
/** 見直しが終わらないまま（オーケストレーターが落ちた）、もう一度見直すまでの間 */
export const TAKEN_LEASE_MS = 5 * 60_000;
/**
 * GitHub は、土台が進んだ後の衝突（`mergeable`）を裏で計算し直すので、すぐに読むと計算中（衝突していないものとして読む）に
 * なりやすい
 */
export const BASE_MOVED_DELAY_MS = 60_000;

export class PlanEngine {
  private readonly host: PlanHost;
  private readonly decider: PlanDecide;
  private readonly reads: PlanReads;
  private readonly observer: PlanObserve;

  constructor(host: PlanHost) {
    this.host = host;
    this.decider = new PlanDecide(host, this);
    this.reads = new PlanReads(host);
    this.observer = new PlanObserve(host, this);
  }

  private get sql(): Pick<SqlStorage, "exec"> {
    return this.host.sql;
  }

  /** オーケストレーターを作るたびに呼ぶ。今ある表は変えない */
  init(): void {
    initPlanTables(this.sql);
  }

  settings(): PlanSettings {
    return planSettings(this.host.env() as unknown as PlanVars, autoStageIn(this.host.env()));
  }

  // ---- 台帳 ----

  private issueRow(issue: number): IssueRow | null {
    return issueRow(this.sql, issue);
  }

  /** 起動する回は、その Issue で前に使った回の番号（起動の依頼・取った記録）より上にする */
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
    return loadLedger(this.sql, issue);
  }

  save(ledger: Ledger): void {
    saveLedger(this.sql, ledger);
  }

  // ---- 合図 ----

  /**
   * 同じ Issue の合図は 1 回の見直しにまとめる（最初の合図から coalesceMs 後。すでに待ちがあれば、早いほう）。
   * GitHub の読みの残りが少なければ、急がない見直しから後に回す（plan-reads.ts）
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

  nextDue(): number | null {
    return this.sql.exec<{ at: number | null }>("SELECT MIN(due_at) AS at FROM plan_pending").one()
      .at;
  }

  /**
   * 毎時の突き合わせ: 台帳に終わっていない回・解いていない人待ちがある Issue、前の見直しでオーケストレーターが進めている状態（終わり・人が
   * 進めている、のほか。マージ・閉じたの Webhook が落ちても拾う）だった Issue、触るファイルの重なりで動いている側に数えている
   * Issue（人が進めている PR も。落ちた合図で待ちを止めたままにしない）と、会話で進めた PR と、渡された Issue を、急がない見直しに積む。
   * list（読めた一覧）があれば、前の見直しから変わっていない Issue は積まない（plan-sweep.ts）。追いつきは渡さない（全部積む）
   */
  sweep(issues: readonly number[], now: number, list: SweepList | null = null): SweepCount {
    const open = openIssues(this.sql, list);
    const all = [...new Set([...open, ...this.observer.unbound(), ...issues])].filter((n) => n > 0);
    const unchanged = list === null ? new Set<number>() : unchangedSince(this.host, list, now);
    const swept = all.filter((issue) => !unchanged.has(issue));
    for (const issue of swept) this.signal(issue, "reconcile", false, now, now);
    return { swept: swept.length, skipped: all.length - swept.length };
  }

  /**
   * 土台のブランチが進んだ: 開いた PR のある Issue（前の見直しでレビュー待ち・Approve 待ち）と、会話で進めた PR を、急がない見直しに積む。
   * 合図は Issue ごとに 1 行にまとまるので、同じマージの出来事や続いたマージが何度届いても、見直しは Issue ごとに 1 回。
   * GitHub が衝突を計算し終えるのを待つため、BASE_MOVED_DELAY_MS 後に見直す
   */
  baseMoved(now: number): number {
    const moved = new Set([...issuesWithPull(this.sql), ...this.observer.unbound()]);
    for (const issue of moved)
      this.signal(issue, "base-moved", false, now, now + BASE_MOVED_DELAY_MS);
    return moved.size;
  }

  /** 出来事が、ほかの Issue や会話で進めた PR の見直しにもなるなら積む（積んだら true） */
  moved({ baseMoved, pull }: { baseMoved?: true; pull?: PrFact }, now: number): boolean {
    const based = baseMoved === true && this.baseMoved(now) > 0;
    const others = wakeHeld(this.sql, this, pull, now) || based;
    if (pull !== undefined) this.decider.notePull(pull, now);
    noteLeft(this.host, this, pull);
    const to = pull === undefined ? null : this.observer.followed(pull);
    if (to !== null) this.signal(to, "pull", true, now);
    return to !== null || others;
  }

  /** 見直しが読まないチェックか commit status が終わった。見直しに積んだら true */
  draftCheck(on: DraftSignal, now: number): boolean {
    return signalDraftCheck(this.host, this, on, now);
  }

  /** 枠の上限を増やしたら、待ちを見直す（次に枠が空くか、毎時の突き合わせまで待たせない） */
  wakeIfRaised(now: number): void {
    if (limitsRaised(this.host.kv, planLimits(this.host))) this.wakeNow("limit-raised", now);
  }

  /** この出来事を受けると、重なりで止める待ちをアラームの外で判定し直しうるか（先に AFK の控えを読むため） */
  readonly mayRejudge = (on: { pull?: PrFact }) => mayRejudge(this.host, this.settings(), on);

  /** 枠の空きに入る待ちを、すぐに見直す */
  wakeNow(cause: string, now: number): void {
    wakeWaiters({ sql: this.sql, host: this.host, engine: this }, { cause, now, at: now });
  }

  nextWakeAt(): number | null {
    return wakeAt(this.host, this.settings().overlapGate, this.nextDue());
  }

  // ---- 見直し ----

  /** 見直しの間に GitHub の答えから読んだ、読みのトークンの枠の残り */
  sawRateLimit(rate: RateLimit, source: TokenSource): void {
    this.reads.saw(rate, source);
  }

  /** 見直しが全部止まったか（急ぐ見直しも後に回すか）を見て、変わったときだけ、管理画面が読む控えに書く */
  private noteStopped(next: NextRead, now: number): void {
    const until = this.reads.stoppedUntil(next, this.settings().readsPerHour, now);
    if (stopChanged(this.host.kv, until, now)) {
      this.host.enqueue({ kind: "plan-stopped", until, at: now });
    }
  }

  /** 止まっている間なら、動き出す時刻を書き直す（止まった時に控えの行が無いと、書いても残らない）。積んだら true */
  restateStopped(now: number): boolean {
    const until = this.host.kv.get<number | null>(STOPPED_KEY) ?? null;
    if (until === null || until <= now) return false;
    this.host.enqueue({ kind: "plan-stopped", until, at: now });
    return true;
  }

  /** 次に読むトークンの残りが少なければ、見直しを枠が戻る時刻まで後に回す（急がないものから。core/read-hold.ts） */
  async runDue(): Promise<number> {
    this.host.transaction(() => this.wakeIfRaised(this.host.now()));
    this.host.transaction(() => wakeOnAlarm(this.host, this, this.decider));
    let done = 0;
    let reads = 0;
    for (let i = 0; i < REVIEWS_PER_ALARM && reads < READS_PER_ALARM; i++) {
      if ((this.nextDue() ?? Infinity) > this.host.now()) break;
      const next = await this.reads.next();
      const now = this.host.now();
      const row = this.host.transaction(() => this.takeDue(next, now));
      if (row === null) break;
      if (row.skip) continue;
      reads += await this.review(row.issue, row.cause, row.attempts, row.urgent === 1);
      done++;
    }
    return done;
  }

  /** 待ちを 1 つ取る。読みの残りで後に回したら skip。待ちが無ければ null */
  private takeDue(
    next: NextRead,
    now: number,
  ):
    | { skip: true }
    | { skip: false; issue: number; urgent: number; attempts: number; cause: string }
    | null {
    const due = this.sql
      .exec<{ issue: number; urgent: number; attempts: number; cause: string }>(
        `SELECT issue, urgent, attempts, cause FROM plan_pending WHERE due_at <= ?
         ORDER BY urgent DESC, due_at, issue LIMIT 1`,
        now,
      )
      .toArray()[0];
    if (!due) return null;
    const held = this.reads.hold(due.urgent === 1, next, this.settings().readsPerHour, now);
    if (held !== null) {
      this.sql.exec(
        "UPDATE plan_pending SET due_at = ? WHERE issue = ? OR (urgent = 0 AND due_at <= ?)",
        held,
        due.issue,
        now,
      );
      this.noteStopped(next, now);
      return { skip: true };
    }
    // 見直しを始めた印を付ける（行は、決め終えてから消す。見直しの間に届いた合図は印を外し、次の 1 回にする）
    this.sql.exec(
      "UPDATE plan_pending SET taken = 1, due_at = ? WHERE issue = ?",
      now + TAKEN_LEASE_MS,
      due.issue,
    );
    return { skip: false, ...due };
  }

  /**
   * 答えは、GitHub を読んだ回数。人の名義の PR を作り直す途中の Issue は、読まず、何も決めない（終わった回の枠だけは空ける）。
   * 読む間に作り直しが始まったか終わったときも、古い姿なので決めない（終えた行が、もう一度見直しに積む）
   */
  async review(issue: number, cause: string, attempts = 0, urgent = true): Promise<number> {
    const started = this.host.now();
    const remakes: RemakeStore = this.host.remakes();
    const mark = remakes.mark(issue);
    if (mark === null) return skipReview(this.host, this, issue, started);
    const verifyCalls = await this.verifyAnswers(issue);
    let read: ObservedRead;
    try {
      read = await this.observer.read(issue, started);
    } catch (error) {
      read = { outcome: "failed", detail: String(error), calls: 0, observed: null };
    }
    read = { ...read, calls: read.calls + verifyCalls };
    const readMs = this.host.now() - started;
    const next = await this.reads.next();
    const now = this.host.now();
    const timing = { started, readMs };
    this.host.transaction(() => {
      this.reads.count(now, read.calls);
      this.noteStopped(next, now);
      dropTaken(this.sql, issue);
      if (read.observed !== null) {
        noteReadable(this.host, issue);
        this.observer.notePull(issue, read.observed, started);
      }
      if (remakes.movedSince(issue, mark)) {
        const undecided = {
          ...read,
          detail: "読む間に、人の名義の PR の作り直しが始まったか終わった",
        };
        this.host.enqueue(
          this.decider.reviewRecord(undecided, { issue, cause, now, timing }, null),
        );
        return;
      }
      this.decider.noteRead(issue, read, now);
      const stamp = this.observer.stampOf(issue, read);
      if (read.observed === null || this.observer.untouched(issue, read.observed)) {
        keepStamp(this.sql, issue, null);
        this.retryRead(read, { issue, cause, attempts, urgent, now });
        this.host.enqueue(this.decider.reviewRecord(read, { issue, cause, now, timing }, null));
        return;
      }
      this.observer.noteOwner(issue, read.observed, started);
      handOver(this.sql, this.ensure(issue), read.observed, this.settings());
      this.decider.decide(read, read.observed, { issue, cause, now, timing });
      keepStamp(this.sql, issue, stamp);
    });
    this.host.transaction(() => noteReviewed(this.host, this, issue, read));
    return read.calls;
  }

  /** 読めなかった見直しは、何も決めず、少し後にもう一度見直す（上限を超えたら、記録して毎時の突き合わせに任せる） */
  private retryRead(
    { outcome }: ObservedRead,
    r: { issue: number; cause: string; attempts: number; urgent: boolean; now: number },
  ): void {
    const { issue, now } = r;
    const attempts = r.attempts + 1;
    if (leaveQueue(this.host, issue, { outcome, attempts }, now)) this.wakeNow("unreadable", now);
    const retried = outcome === "failed" || outcome === "rate-limited";
    if (!retried || attempts >= MAX_READ_ATTEMPTS) return;
    requeueRead(this.sql, { ...r, attempts }, now + READ_RETRY_MS * attempts);
  }

  /** 毎時のまとめ */
  queueStats(): QueueStats {
    return queueStatsOf(this.sql, this.host, planLimits(this.host));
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

  /**
   * 出来事を見直しの合図にする（cause は出来事の種類。無ければ fallback）。生存の知らせは回の行に書くだけ。答えのコメントは
   * answered。合図にしなければ false
   */
  event(issue: number, event: TurnEvent | null, fallback: string, now: number): boolean {
    if (event?.type === "answered") return this.answered(issue, event, now);
    if (event?.type === "heartbeat") this.alive(issue, event.run, now);
    else this.signal(issue, event?.type ?? fallback, true, now);
    return true;
  }

  /**
   * 人の答えのコメント。今の答え待ちの問いより後なら台帳に書いて見直す（true）。ほかは捨てる（見直さない）。
   * 書き手の権限を受け口が聞けなかった答え（verify）は、台帳に書かずに覚え、見直しで聞き直す（verifyAnswers）
   */
  private answered(
    issue: number,
    answer: { commentId: number; at: number; verify?: string },
    now: number,
  ): boolean {
    if (!this.issueRow(issue)) return false;
    const before = this.load(issue);
    const after = answered(before, (run) => this.host.question(issue, run), answer, now);
    if (after === before) return false;
    if (answer.verify === undefined) this.save(after);
    else {
      this.sql.exec(
        `INSERT INTO plan_answer_checks (issue, comment_id, login, at) VALUES (?, ?, ?, ?)
         ON CONFLICT (issue, comment_id) DO NOTHING`,
        issue,
        answer.commentId,
        answer.verify,
        answer.at,
      );
    }
    this.signal(issue, answer.verify === undefined ? "answered" : "answer-unverified", true, now);
    return true;
  }

  /**
   * 書き手の権限を受け口が聞けなかった答え（plan_answer_checks）を聞き直す。権限があれば答えとして台帳に書き、権限が無ければ
   * 捨てる。聞けなければ残す（次の見直し。毎時の突き合わせも、解いていない人待ちの Issue を見直す）。今の答え待ちに効かなく
   * なった答えは、聞かずに捨てる。答えは、GitHub に聞いた回数
   */
  private async verifyAnswers(issue: number): Promise<number> {
    const checks = this.sql
      .exec<{ comment_id: number; login: string; at: number }>(
        "SELECT comment_id, login, at FROM plan_answer_checks WHERE issue = ? ORDER BY comment_id",
        issue,
      )
      .toArray();
    let calls = 0;
    for (const c of checks) {
      const answer = { commentId: c.comment_id, at: c.at };
      const question = (run: number) => this.host.question(issue, run);
      const now = this.host.now();
      const counts = (l: Ledger) => answered(l, question, answer, now);
      const ledger = this.load(issue);
      if (counts(ledger) === ledger) {
        this.forgetAnswerCheck(issue, c.comment_id);
        continue;
      }
      const { writer, asked } = await this.host.isWriter(c.login);
      if (asked) calls++;
      if (writer === null) continue;
      this.host.transaction(() => {
        this.forgetAnswerCheck(issue, c.comment_id);
        if (writer) this.update(issue, counts);
      });
    }
    return calls;
  }

  private forgetAnswerCheck(issue: number, commentId: number): void {
    this.sql.exec(
      "DELETE FROM plan_answer_checks WHERE issue = ? AND comment_id = ?",
      issue,
      commentId,
    );
  }

  /** 人の名義の PR の作り直しを始めるので、まだ取られていない回を引き上げる */
  readonly recall = (issue: number, now: number) => recallRun(this.host, this, issue, now);

  /** 起動の受け手が /fire を呼ぶ前か */
  awaitingFire(r: FireRequest): boolean {
    return awaitingFireOf(this.sql, r);
  }

  fired(r: FireRequest, at: number): void {
    this.update(r.issue, (l) => fired(l, r.run, r.job, at));
    // 取るまでの期限で見直す（取らなければ、plan が出し直す）
    this.signal(r.issue, "fired", true, at, at + START_DEADLINE_MS);
  }

  /** 回を起動の失敗で終え、見直す（plan が人待ちを決める）。終えたら true */
  fireGaveUp(r: FireRequest, now: number): boolean {
    const before = this.issueRow(r.issue) ? this.load(r.issue) : null;
    if (before === null || !awaitingFire(before, r.run, r.job)) return false;
    this.save(fireGaveUp(before, r.run, r.job, now));
    keepSignals(this.sql, r.issue);
    this.host.enqueue({ kind: "run-end", issue: r.issue, run: r.run, end: "fire-failed", at: now });
    this.signal(r.issue, "fire-failed", true, now);
    return true;
  }

  /** 回を宛先違いで終え、見直す（plan が人待ちを決める）。D1 の終わりは、着手しなかった起動の失敗に入れる */
  refuse(issue: number, run: number, now: number): boolean {
    const after = this.issueRow(issue) ? refused(this.load(issue), run, now) : null;
    if (after === null) return false;
    this.save(after);
    this.host.enqueue({ kind: "run-end", issue, run, end: "fire-failed", at: now });
    this.signal(issue, "fire-mismatch", true, now);
    return true;
  }

  /** `/claim`。取った記録はオーケストレーターが claims に書く */
  claim(issue: number, run: number, now: number): Job | null {
    this.ensure(issue);
    const got = claimed(this.load(issue), run, now);
    if (got === null) return null;
    this.save(got.ledger);
    this.signal(issue, "claim", true, now);
    return got.job;
  }

  /**
   * `/done`。stale: 回が無い・もう終わった・新しい回がある。整えか調査の回の終わりなら、そのラベル（refinedLabels）を 1 度だけ書く
   * （次の見直しのラベルの書き込みに足す）。見立ては、まだ確定していなければ確定する
   */
  finish(
    {
      issue,
      run,
      outcome,
      assessment,
      remaining,
    }: Pick<DoneInput, "issue" | "run" | "outcome" | "assessment" | "remaining">,
    now: number,
  ): boolean {
    this.ensure(issue);
    const got = finished(this.load(issue), run, outcome, now);
    if (got.stale) return false;
    this.save(got.ledger);
    const adding = encodeAdding(refinedLabels(outcome));
    if (adding !== null) {
      this.sql.exec("UPDATE plan_issues SET mode_add = ? WHERE issue = ?", adding, issue);
    }
    noteRemaining(this.sql, issue, outcome, remaining);
    settleAssessment(this.sql, issue, assessment, now);
    handBack(this.sql, issue, run, outcome);
    this.signal(issue, `done:${outcome}`, true, now);
    return true;
  }

  canFinish(issue: number, run: number): boolean {
    return canFinishOf(this.sql, issue, run);
  }

  /** PR の版を積んだ回を決める（src/github/core/pulls.ts の revisionRun） */
  currentRun(issue: number): CurrentRun | null {
    return currentRunOf(this.sql, issue);
  }

  /** `/done` が終わり方を確かめる */
  jobOf(issue: number, run: number): Job | null {
    return jobOfRun(this.sql, issue, run);
  }

  /**
   * Ready の失敗の人待ちに入る（plan が理由のラベルを書き、頭の commit が替わるか Ready になれば解く）。今が人待ちか、
   * 作り直しの途中なら、人待ちにしない（作り直しを終えた後の見直しが、もう一度 Ready を頼む）
   */
  readyFailed(r: ReadyRequest, now: number): void {
    this.ensure(r.issue);
    waitReady(this.host, this, r, now);
    this.signal(r.issue, "ready-failed", true, now);
  }

  /** 台帳 → ラベル → 書き終えた時刻、の順の最後 */
  labelWritten(sync: LabelSync, now: number): void {
    if (!this.issueRow(sync.issue)) return;
    const ledger = this.load(sync.issue);
    const waits = waitsWritten(ledger, sync, now);
    // マージの後に next:implement を外し終えたら、ここで仕事のまとまりを閉じる（後で人が付け直したものは、新しい合図）
    const phase = this.issueRow(sync.issue)?.phase ?? null;
    this.save(readyCleared({ ...ledger, waits }, sync.remove, phase, now));
    // 整えか調査の回の終わりで書くラベルを書き終えたら、控えから消す（後で人が外しても、付け直さない）
    const pending = parseAdding(this.issueRow(sync.issue)?.mode_add ?? null);
    const left = addingLeft(pending, sync.add);
    if (left.length !== pending.length) {
      this.sql.exec(
        "UPDATE plan_issues SET mode_add = ? WHERE issue = ?",
        encodeAdding(left),
        sync.issue,
      );
    }
    assessmentWritten(this.sql, sync);
    signalsWritten(this.sql, sync);
    this.signal(sync.issue, "label-written", true, now);
  }

  // ---- 読む ----

  /** 生存の知らせに Issue と回が無いとき */
  sessionRun(sessionId: string): { issue: number; run: number } | null {
    return sessionRunOf(this.sql, sessionId);
  }

  /** `/owner` */
  owner(sessionIds: readonly string[]): OwnerAnswer {
    return ownerOf(this.sql, sessionIds);
  }

  /** Slack の知らせの受け手が、送る前に聞く */
  waitingNow(issue: number): boolean {
    return waitingNowOf(this.sql, issue);
  }

  /** 承認を待たずに分ける前に、その案を出した回の人待ちのままかを、分割の受け手が聞く */
  waitingRun(issue: number): number | null {
    return waitingRunOf(this.sql, issue);
  }

  /** 人の PR を Issue のブランチから作る前に、`POST /pull` が聞く */
  heldByAi(issue: number): boolean {
    return heldByAiOf(this.sql, issue);
  }

  approvals(): { issue: number; pr: number | null; since: number }[] {
    return approvalsOf(this.sql);
  }

  views(): PlanView[] {
    return viewsOf(this.sql);
  }
}
