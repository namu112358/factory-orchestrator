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
import { LABELS } from "../flow/core/labels.ts";
import { AI_DEADLINE_MS, START_DEADLINE_MS } from "../flow/core/rules.ts";
import type { Job, TurnEvent } from "../flow/core/types.ts";
import type { CurrentRun } from "../github/core/pulls.ts";
import { readObserved, type ObservedRead, type ReadEnv } from "../github/observe.ts";
import type { QueueStats } from "../slack/core/slack.ts";
import { addingLeft, encodeAdding, parseAdding, refinedLabels } from "./core/label-of.ts";
import { linkedWant, noRunsYet } from "./core/next-work.ts";
import {
  alive,
  answered,
  applyPlan,
  awaitingFire,
  claimed,
  finished,
  fireGaveUp,
  fired,
  lastRun,
  planSettings,
  readyCleared,
  type PlanSettings,
  type PlanVars,
  waiting,
} from "./core/plan-ledger.ts";
import type { Ledger, WaitRow } from "./core/plan.ts";
import { PlanDecide, planLimits } from "./plan-decide.ts";
import { knownGates } from "./plan-gates.ts";
import type { PlanHost } from "./plan-host.ts";
import { assessmentWritten, settleAssessment } from "./plan-labels.ts";
import { initPlanTables, issueRow, type IssueRow, loadLedger, saveLedger } from "./plan-store.ts";
import { dropTouch } from "./plan-touch.ts";
import {
  approvalsOf,
  awaitingFireOf,
  canFinishOf,
  currentRunOf,
  heldByAiOf,
  HOUR_MS,
  jobOfRun,
  ownerOf,
  type PlanView,
  queueStatsOf,
  readsInHourOf,
  sessionRunOf,
  viewsOf,
  waitingNowOf,
} from "./plan-views.ts";

export type { PlanView } from "./plan-views.ts";

/** 超えたら記録して、毎時の突き合わせに任せる */
const MAX_READ_ATTEMPTS = 3;
/** 回数ごとに延ばす */
export const READ_RETRY_MS = 60_000;
/** 残りは次のアラーム */
const REVIEWS_PER_ALARM = 20;
/**
 * 1 回のアラームで GitHub を読む回数の目安。Workers の無料の枠は、1 回の呼び出しで外へ出せるのが 50 回までで、超えた見直しは
 * 読めずに落ちる。目安に届く前に始めた最後の見直しの分（ふつうは 7 回まで。ブランチの候補とレビューの書き手が多い Issue では
 * それより増える）と、GitHub App のトークンを作る 2 回を残して切り上げる（残りは次のアラーム）
 */
export const READS_PER_ALARM = 30;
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

  constructor(host: PlanHost) {
    this.host = host;
    this.decider = new PlanDecide(host, this);
  }

  private get sql(): Pick<SqlStorage, "exec"> {
    return this.host.sql;
  }

  /** オーケストレーターを作るたびに呼ぶ。今ある表は変えない */
  init(): void {
    initPlanTables(this.sql);
  }

  settings(): PlanSettings {
    return planSettings(this.host.env() as unknown as PlanVars);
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
   * 急がない見直しは、読む回数の上限を超えたら次の時間帯に回す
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
   * Issue（人が進めている PR も。落ちた合図で待ちを止めたままにしない）と、渡された Issue を、急がない見直しに積む
   */
  sweep(issues: readonly number[], now: number): number {
    const open = this.sql
      .exec<{ issue: number }>(
        `SELECT DISTINCT r.issue FROM plan_runs r JOIN plan_issues i ON i.issue = r.issue
         WHERE r.end IS NULL AND r.requested_at > COALESCE(i.closed_at, -1)
         UNION SELECT DISTINCT w.issue FROM plan_waits w JOIN plan_issues i ON i.issue = w.issue
         WHERE w.released_at IS NULL AND w.since > COALESCE(i.closed_at, -1)
         UNION SELECT issue FROM plan_issues WHERE phase IS NULL OR phase NOT IN ('done', 'human-driven')
         UNION SELECT issue FROM plan_issues WHERE touch_live = 1`,
      )
      .toArray()
      .map((r) => r.issue);
    const all = [...new Set([...open, ...issues])].filter((n) => n > 0);
    for (const issue of all) this.signal(issue, "reconcile", false, now, now);
    return all.length;
  }

  /**
   * 土台のブランチが進んだ: 開いた PR のある Issue（前の見直しでレビュー待ち・Approve 待ち）を、急がない見直しに積む。
   * 合図は Issue ごとに 1 行にまとまるので、同じマージの出来事や続いたマージが何度届いても、見直しは Issue ごとに 1 回。
   * GitHub が衝突を計算し終えるのを待つため、BASE_MOVED_DELAY_MS 後に見直す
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

  /** 盤面が読む */
  readsInHour(now: number): { calls: number; limit: number } {
    return readsInHourOf(this.sql, now, this.settings().readsPerHour);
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
   * 読む回数の上限を超えたら、急がない見直しを次の時間帯に回す（急ぐ見直しは、上限の 2 倍で同じく回す）
   */
  async runDue(): Promise<number> {
    let done = 0;
    let reads = 0;
    for (let i = 0; i < REVIEWS_PER_ALARM && reads < READS_PER_ALARM; i++) {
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
      reads += await this.review(row.issue, row.cause, row.attempts, row.urgent === 1);
      done++;
    }
    return done;
  }

  /** PR の変更ファイルは、重なりを確かめる実装の待ちがあるときだけ読む（頭ごとに 1 回。無ければ見積もりで数える） */
  private wantFiles(issue: number): boolean {
    if (!this.settings().overlapGate) return false;
    return (
      this.sql
        .exec(
          "SELECT 1 FROM plan_issues WHERE turn = 'waiting' AND job = 'implement' AND issue != ? LIMIT 1",
          issue,
        )
        .toArray().length > 0
    );
  }

  /** 書いた人は、新しい Issue を自動で拾うかだけに使う（動いている Issue では聞かない） */
  private askAuthor(issue: number): boolean {
    return this.settings().autoRefine && noRunsYet(this.load(issue));
  }

  /** 答えは、GitHub を読んだ回数 */
  async review(issue: number, cause: string, attempts = 0, urgent = true): Promise<number> {
    const env = this.host.env() as unknown as ReadEnv;
    const started = this.host.now();
    const verifyCalls = await this.verifyAnswers(issue);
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
          knownGates: knownGates(this.sql, started),
          isWriter: (login) => this.host.isWriter(login),
          wantFiles: this.wantFiles(issue),
          touchSha: this.issueRow(issue)?.touch_sha ?? null,
          askAuthor: this.askAuthor(issue),
          wantLinked: linkedWant(this.load(issue)),
        },
      );
    } catch (error) {
      read = { outcome: "failed", detail: String(error), calls: 0, observed: null };
    }
    read = { ...read, calls: read.calls + verifyCalls };
    const now = this.host.now();
    const timing = { started, readMs: now - started };
    this.host.transaction(() => {
      this.countReads(now, read.calls);
      // 見直しの間に合図が届いた行は残す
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
        if (read.outcome === "not-found") {
          dropTouch(this.sql, issue, (w) => this.signal(w, "overlap", true, now));
        }
        this.host.enqueue(this.decider.reviewRecord(read, { issue, cause, now, timing }, null));
        return;
      }
      this.decider.decide(read, read.observed, { issue, cause, now, timing });
    });
    return read.calls;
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
    this.host.enqueue({ kind: "run-end", issue: r.issue, run: r.run, end: "fire-failed", at: now });
    this.signal(r.issue, "fire-failed", true, now);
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
   * `/done`。stale: 回が無い・もう終わった・新しい回がある。整えの回の終わりなら、そのラベル（refinedLabels）を 1 度だけ書く
   * （次の見直しのラベルの書き込みに足す）。見立ては、まだ確定していなければ確定する
   */
  finish(
    {
      issue,
      run,
      outcome,
      assessment,
    }: Pick<DoneInput, "issue" | "run" | "outcome" | "assessment">,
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
    settleAssessment(this.sql, issue, assessment, now);
    if (outcome === "refined-interactive") {
      this.sql.exec("UPDATE plan_issues SET note_run = ? WHERE issue = ?", run, issue);
    }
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
   * Ready の失敗の人待ちに入る（plan が理由のラベルを書き、頭の commit が替わるか Ready になれば解く）。今が人待ちなら何もしない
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

  /** 台帳 → ラベル → 書き終えた時刻、の順の最後 */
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
      // 理由のラベルを書く写しが、人待ちを解いた後に流れた（書く前に原因が消えた）: 付いたラベルは消し残しとして、
      // 外し終えていないことにする（次の見直しが外す。人が止めたと読まない）
      if (w.releasedAt !== null && w.labelWrittenAt === null && added.has(k)) {
        return { ...w, labelWrittenAt: now, labelClearedAt: null };
      }
      if (w.releasedAt !== null && w.labelClearedAt === null && removed.has(k)) {
        return { ...w, labelClearedAt: now };
      }
      return w;
    });
    // マージの後に next:implement を外し終えたら、ここで仕事のまとまりを閉じる（後で人が付け直したものは、新しい合図）
    const phase = this.issueRow(sync.issue)?.phase ?? null;
    this.save(readyCleared({ ...ledger, waits }, sync.remove, phase, now));
    // 整えの回の終わりで書くラベルを書き終えたら、控えから消す（後で人が外しても、付け直さない）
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
