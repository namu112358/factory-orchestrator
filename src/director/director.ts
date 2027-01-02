import { DurableObject } from "cloudflare:workers";

import { D1Health } from "../d1/d1-health.ts";
import { meterMethods, SqlMeter, type MeterUsage, type SqlExec } from "../d1/sql-meter.ts";
import { ThrottleGate, type ThrottleView } from "../d1/throttle-gate.ts";
import { AccountRestStore } from "../dispatch/account-rest-store.ts";
import {
  ClaimStore,
  newSecret,
  sha256,
  type ClaimAuthSummary,
  type ClaimResult,
  type DoneCheck,
  type OwnerByToken,
  type FinishResult,
} from "../dispatch/claim-store.ts";
import { type FireRequest, type LabelSync, type ReadyRequest } from "../dispatch/core/dispatch.ts";
import type { FireAccountView, FirePortView } from "../dispatch/core/fire-budget.ts";
import type { OwnerAnswer } from "../dispatch/core/owner.ts";
import type { Refusal, RefuseResult } from "../dispatch/core/refuse.ts";
import type { ClaimInput, DoneInput } from "../dispatch/core/run.ts";
import { sendActions } from "../dispatch/dispatch.ts";
import { FireFlow } from "../dispatch/fire-flow.ts";
import { FireStore, type FireLimits } from "../dispatch/fire-store.ts";
import { LabelStore } from "../dispatch/label-store.ts";
import { type AssignResult, type IssueOwners, OwnerStore } from "../dispatch/owner-store.ts";
import { directorThrottleOf, directorUsageLimitsOf, limitsOf } from "../dispatch/ports.ts";
import type { Resumed } from "../flow/core/account-resume.ts";
import { promiseOf } from "../flow/core/promise.ts";
import type { Action } from "../flow/core/types.ts";
import { readsCheck } from "../github/core/observe.ts";
import { READ_TIMEOUT_MS, type ReadEnv, type WriterAnswer } from "../github/observe.ts";
import { PullLedger } from "../github/pull-ledger.ts";
import { ReviewerPermissions } from "../github/reviewer-permissions.ts";
import { fetchWriter } from "../github/writer.ts";
import { CatchUpStore, type CatchUpView } from "../reconcile/catch-up-store.ts";
import { d1Recovery, throttleRecovery } from "../reconcile/core/catch-up.ts";
import { namingOf } from "../repository/naming.ts";
import { repositoryOf } from "../repository/repository.ts";
import {
  type ApprovalEntry,
  type DmNotice,
  type HumanEntry,
  type QueueStats,
  type RestNotice,
} from "../slack/core/slack.ts";
import { HumanEntryStore } from "../slack/human-entries.ts";
import { sendNotices } from "../slack/slack.ts";
import { AxiomCountStore } from "../telemetry/axiom-counts.ts";
import type { AxiomCounts } from "../telemetry/core/axiom.ts";
import { prepareTelemetry, recordCoverage, reportCaughtError } from "../telemetry/coverage.ts";
import { AfkStore, afkViews } from "./afk-store.ts";
import { CheckRetries } from "./check-retries.ts";
import {
  isShadow,
  type BeginFire,
  type BeginLabel,
  type D1Status,
  type Delivery,
  type FireOutcome,
  type FireResult,
  type RecordStatement,
} from "./contract.ts";
import { earliest, nextAlarmAt } from "./core/alarm.ts";
import { CheckWindows } from "./core/check-windows.ts";
import type { JudgedPull, Remake, RemakeMove, RemakeSource } from "./core/remake.ts";
import { D1WriteError, Outbox } from "./outbox.ts";
import { knownGates } from "./plan-gates.ts";
import { ownerSignals } from "./plan-owner.ts";
import { claimViews, withAssessed } from "./plan-views.ts";
import { PlanEngine, type PlanView, type SweepCount, type SweepList } from "./plan.ts";
import type { OutboxRecord } from "./records.ts";
import { RemakeStore } from "./remake-store.ts";
import { initDirectorSchema } from "./schema.ts";
import { type ChangeKind, DirectorScope } from "./scope.ts";

/** 記録を D1 に書けなかったとき・アラームの処理が失敗したときに、次のアラームを掛ける間 */
export const RETRY_MS = 60_000;

/** flush が上限で止めたとき、続きを書くアラームまでの長さ */
export const DRAIN_MS = 1_000;

/** accepted: 見直しの合図にした */
type ReceiveResult = { duplicate: boolean; accepted: boolean };

/**
 * オーケストレーター。決め方は、今の姿を読んで決める形（src/director/plan.ts。判定は src/director/core/plan.ts・plan-ledger.ts。docs/design/director.md）。
 * 出来事・`/claim`・`/done`・起動の結果・ラベルを書き終えたことを、Issue ごとの見直しの合図にし、アラームで見直す。
 * 取った記録・起動の依頼・PR の版・回の持ち主・送る口は、ここに持つ。
 * 台帳と「書くはずの記録」は 1 つのトランザクションで SQLite に入れ、その後で D1 に書く。
 * D1 に書けなかった記録は SQLite に残り、次の出来事かアラームで書き直す（D1 の側は id で重複を捨てる）。
 */
export class Director extends DurableObject<Env> {
  private readonly planner: PlanEngine;
  /** 合図の終わりに sql_usage_ops へ 1 回書く */
  private readonly meter: SqlMeter;
  private readonly accountRest: AccountRestStore;
  private readonly fires: FireStore;
  private readonly owners: OwnerStore;
  private readonly fireFlow: FireFlow;
  private readonly humans: HumanEntryStore;
  private readonly pulls: PullLedger;
  private readonly claims: ClaimStore;
  private readonly labels: LabelStore;
  private readonly catchUp: CatchUpStore;
  private readonly throttle: ThrottleGate;
  private readonly d1Health: D1Health;
  private readonly outbox: Outbox;
  private readonly axiom: AxiomCountStore;
  private readonly permissions: ReviewerPermissions;
  private readonly remakes: RemakeStore;
  private readonly afk = new AfkStore(() => ({
    sql: this.sql,
    db: this.scope.env.DB,
    owners: this.owners,
  }));
  private readonly checkWindows = new CheckWindows();
  private readonly scope = new DirectorScope(this.ctx, () => this.env);
  private readonly checkRetries = new CheckRetries(this.ctx.storage.kv, () => this.scope.env);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.meter = new SqlMeter(ctx.storage.sql, () => this.now());
    // 作ったときのスキーマ作成の行は、次の合図の書き出しで `schema` として数える
    this.meter.label("schema");
    // 数えを書く前に、絞るかを決める（絞っている間は数えを書かない）
    this.meter.setGate((written) => this.throttle.gate(written));
    this.planner = new PlanEngine({
      sql: this.meter.sql,
      env: () => this.scope.env,
      now: () => this.now(),
      transaction: (fn) => this.ctx.storage.transactionSync(fn),
      enqueue: (record) => this.enqueue(record),
      shadow: () => isShadow(this.scope.env.DIRECTOR_MODE),
      kv: this.ctx.storage.kv,
      limits: () => limitsOf(this.scope.env),
      naming: () => namingOf(this.scope.env),
      nextLabelSeq: (issue) => this.labels.nextLabelSeq(issue),
      owners: () => this.owners,
      fireHold: (issue, work, now) => this.fires.fireHold(issue, work, now),
      ...afkViews(this.afk),
      pulls: () => this.pulls,
      remakes: () => this.remakes,
      runFloor: (issue) => this.scope.floors.floor(this.sql, issue),
      enterHuman: (issue, why, now) => this.humans.enter(issue, why, now),
      question: (issue, run) => this.claims.question(issue, run),
      unclaimedExpired: (issue, run, now) =>
        this.accountRest.runResolved(issue, run, "unclaimed", now),
      githubFetch: (input, init) => this.githubFetch(input, init),
      isWriter: (login) => this.isWriter(login),
    });
    this.accountRest = new AccountRestStore({
      sql: this.meter.sql,
      env: () => this.scope.env,
      enqueue: (record) => this.enqueue(record),
      shadow: () => isShadow(this.scope.env.DIRECTOR_MODE),
    });
    this.owners = Director.ownersOf(this);
    this.fires = new FireStore({
      sql: this.meter.sql,
      env: () => this.scope.env,
      enqueue: (record) => this.enqueue(record),
      fireGaveUp: (request, now) => this.planner.fireGaveUp(request, now),
      owners: () => this.owners,
      accountRest: () => this.accountRest,
    });
    this.fireFlow = Director.fireFlowOf(this);
    this.pulls = Director.pullsOf(this);
    this.claims = Director.claimsOf(this);
    this.labels = Director.labelsOf(this);
    this.humans = Director.humansOf(this);
    this.catchUp = Director.catchUpOf(this);
    this.throttle = Director.throttleOf(this);
    this.d1Health = Director.d1HealthOf(this);
    this.outbox = Director.outboxOf(this);
    this.axiom = new AxiomCountStore(this.meter.sql);
    this.permissions = new ReviewerPermissions(this.meter.sql);
    this.remakes = new RemakeStore(this.meter.sql, this.planner, this.planner.recall);
    initDirectorSchema(this.sql);
    this.planner.init();
    // 作り直された後の最初の呼び出し（アラームを含む）の前に、見直しの待ちに合うアラームを掛け直す
    // （合図を台帳に書いた後、アラームを張る前に落ちても、残った待ちを流す）
    void ctx.blockConcurrencyWhile(() => this.ensureAlarm());
  }

  // 部品は static で作る（prototype のメソッドは meterMethods が包むので、作る途中で呼ぶと数えを書き出してしまう）
  private static ownersOf(self: Director): OwnerStore {
    return new OwnerStore({
      sql: self.meter.sql,
      enqueue: (record) => self.enqueue(record),
      shadow: () => isShadow(self.scope.env.DIRECTOR_MODE),
      ...ownerSignals(self.meter.sql, () => self.planner),
    });
  }

  private static fireFlowOf(self: Director): FireFlow {
    return new FireFlow({
      env: () => self.scope.env,
      enqueue: (record) => self.enqueue(record),
      fires: () => self.fires,
      accountRest: () => self.accountRest,
      runOwner: (issue) => self.owners.runOwner(issue),
      awaitingFire: (request) => self.planner.awaitingFire(request),
      fired: (request, now) => self.planner.fired(request, now),
      sql: self.meter.sql,
    });
  }

  private static pullsOf(self: Director): PullLedger {
    return new PullLedger({
      sql: self.meter.sql,
      enqueue: (record) => self.enqueue(record),
      currentRun: (issue) => self.planner.currentRun(issue),
      lastDone: (issue) => self.claims.lastDone(issue),
    });
  }

  private static claimsOf(self: Director): ClaimStore {
    return new ClaimStore({
      sql: self.meter.sql,
      enqueue: (record) => self.enqueue(record),
      claim: (issue, run, now) => self.planner.claim(issue, run, now),
      canFinish: (issue, run) => self.planner.canFinish(issue, run),
      finish: (done, now) => self.planner.finish(done, now),
      runOwner: (issue) => self.owners.runOwner(issue),
      accountRest: () => self.accountRest,
      pulls: () => self.pulls,
      ...claimViews(self.meter.sql),
    });
  }

  private static labelsOf(self: Director): LabelStore {
    return new LabelStore({
      sql: self.meter.sql,
      labelWritten: (sync, now) => self.planner.labelWritten(sync, now),
    });
  }

  private static catchUpOf(self: Director): CatchUpStore {
    return new CatchUpStore({
      sql: self.meter.sql,
      real: self.ctx.storage.sql,
      env: () => self.scope.env,
      now: () => self.now(),
      githubFetch: (input, init) => self.githubFetch(input, init),
      transaction: (fn) => self.ctx.storage.transactionSync(fn),
      sweep: (issues, now) => self.planner.sweep(issues, now).swept,
    });
  }

  // 数えの書き出しの関門の中から呼ぶので、口からオーケストレーターの prototype のメソッド（now のほか）を呼ばない
  private static throttleOf(self: Director): ThrottleGate {
    return new ThrottleGate({
      real: self.ctx.storage.sql,
      now: () => self.now(),
      writtenLimit: () => directorUsageLimitsOf(self.scope.env).writtenLimit,
      throttleRatio: () => directorThrottleOf(self.scope.env).throttleRatio,
      released: (previous, now) => {
        const mark = throttleRecovery(previous, null, now);
        if (mark === null) return;
        self.catchUp.raise(mark);
        void self.ctx.storage.setAlarm(now);
      },
    });
  }

  private static d1HealthOf(self: Director): D1Health {
    return new D1Health({
      sql: self.meter.sql,
      env: () => self.scope.env,
      now: () => self.now(),
      outboxCounts: () => self.outbox.counts(),
      recovered: (before, now) => {
        const mark = d1Recovery(before, false, now);
        if (mark !== null) self.catchUp.raise(mark);
      },
    });
  }

  private static outboxOf(self: Director): Outbox {
    return new Outbox({
      sql: self.meter.sql,
      env: () => self.scope.env,
      now: () => self.now(),
      transaction: (fn) => self.ctx.storage.transactionSync(fn),
      repository: () => repositoryOf(self.scope.env),
      throttle: () => self.throttle,
      d1Health: () => self.d1Health,
      dispatch: (actions) => self.dispatch(actions),
      sendPendingNotices: () => self.humans.sendPending(),
    });
  }

  private static humansOf(self: Director): HumanEntryStore {
    return new HumanEntryStore({
      sql: self.meter.sql,
      now: () => self.now(),
      shadow: () => isShadow(self.scope.env.DIRECTOR_MODE),
      enqueue: (record) => self.enqueue(record),
      notify: (notices) => self.notify(notices),
      waitingNow: (issue) => self.planner.waitingNow(issue),
      accountRest: () => self.accountRest,
      pulls: () => self.pulls,
      claims: () => self.claims,
    });
  }

  /** 今の時刻。オーケストレーターが時計を読むのはここだけ（テストで差し替える） */
  protected now(): number {
    return Date.now();
  }

  /**
   * 出来事を受ける。同じ配送の ID は 2 回めを捨てる。出来事は「この Issue を見直せ」という合図としてだけ使い、中身で番を変えない。
   * 事実（PR・チェック・レビュー・人）は台帳と D1 に書く。生存の知らせは、回の行に書くだけ（見直さない）
   */
  async receive(delivery: Delivery): Promise<ReceiveResult> {
    await this.scope.refresh(this.now());
    const rejudges = this.planner.mayRejudge(delivery);
    return this.written((now) => this.receiveSync(delivery, now), rejudges);
  }

  /** receive のトランザクションの中身 */
  private receiveSync(delivery: Delivery, now: number): ReceiveResult {
    this.planner.wakeIfRaised(now);
    if (!this.noteDelivery(delivery, now)) return { duplicate: true, accepted: false };
    const issue = delivery.issue > 0 ? delivery.issue : (delivery.pull?.issue ?? 0);
    const moved = this.planner.moved(delivery, now);
    // 担当者を付けた・外しただけの出来事では、担当者待ちの Issue（OwnerStore が積む）のほかは見直さない（見立ての付く前の Issue を拾わない）
    const noted = delivery.event === null && !delivery.pull && delivery.people !== undefined;
    if (issue <= 0 || noted) return { duplicate: false, accepted: moved };
    return this.signalIssue(delivery, issue, now);
  }

  private signalIssue(delivery: Delivery, issue: number, now: number): ReceiveResult {
    // 見直しが読まないチェック（Pullfrog の実行そのもの・ほかの App のチェック）の終わりでは、見直さない（設定に無いチェックは draftCheck）
    const { event, pull } = delivery;
    const read = pull?.kind !== "check" || readsCheck(pull, namingOf(this.scope.env));
    // 番に関係のないラベルの付け外し（touch）も、ほかの出来事と同じく見直しの合図にする（まとめで 1 回）
    const accepted = read && this.planner.event(issue, event, pull?.kind ?? "fact", now);
    return { duplicate: false, accepted };
  }

  /** 配送を覚え、事実（PR・人）を台帳に書く。前に受けた配送なら false */
  private noteDelivery(delivery: Delivery, now: number): boolean {
    const id = delivery.deliveryId;
    const seen = this.sql.exec("SELECT 1 FROM deliveries WHERE delivery_id = ?", id);
    if (seen.toArray().length > 0) return false;
    this.sql.exec("INSERT INTO deliveries (delivery_id, received_at) VALUES (?, ?)", id, now);
    if (delivery.pull) this.pulls.note(delivery.pull, delivery.receivedAt ?? now);
    this.owners.noteDelivery(delivery, { now, ownMarkAt: this.labels.markAt(delivery.issue) });
    return true;
  }

  /**
   * 見直しが読まないチェックが PR で終わった・commit status が commit で終わった合図。記録は受け口が D1 に書くので、配送の表にも送り待ちにも書かない
   * （2 回届いても、同じ 1 回の見直しにまとまる）
   */
  async draftCheck(on: Parameters<PlanEngine["draftCheck"]>[0]): Promise<void> {
    if (this.planner.draftCheck(on, this.now())) await this.ensureAlarm();
  }

  /** この commit の付いたチェックの判定を、受け口が頼むか（もう頼んであれば false） */
  openCheckWindow(sha: string): Promise<boolean> {
    return promiseOf(() => this.checkWindows.open(sha, this.now()));
  }

  /** 受け口が、その頼みを積めなかった。次の出来事でまた頼めるようにし、来なくてもアラームで積み直す */
  async closeCheckWindow(sha: string): Promise<void> {
    this.checkWindows.close(sha);
    this.checkRetries.missed(sha, this.now());
    await this.ensureAlarm();
  }

  /**
   * 受け口が D1 に書けなかった記録を、送り待ちに積む。D1 が戻ったら、ほかの記録と同じく古い順に書く。
   * ここでは D1 に書きに行かない（書けなかった直後なので）。送り待ちがあるので、アラームが RETRY_MS 後までに書き直す
   */
  async defer(statements: RecordStatement[]): Promise<void> {
    if (statements.length === 0) return;
    const now = this.now();
    this.enqueue({ kind: "d1", statements, at: now });
    await this.scheduleAlarm(now, false);
  }

  /** `GET /state` の `d1`。数は、聞かれたときだけ数える */
  d1Status(): Promise<D1Status> {
    return promiseOf(() => this.outbox.status());
  }

  /** 書き込みの上限に当たった日の記録（毎時の控えが読む。docs/design/director.md の「上限に当たった履歴」） */
  limitHits(): Promise<ReturnType<Outbox["limitHits"]>> {
    return promiseOf(() => this.outbox.limitHits());
  }

  /**
   * 見直しと D1 への書き込みは、別々に例外を受ける（D1 に書けなくても、見直し・起動・期限は止めない）。
   * 見直しが失敗したときだけ、次のアラームを RETRY_MS 後に掛ける。D1 に書けないときは、いちばん近い見直しの時刻と
   * RETRY_MS 後の早い方に掛ける（送り待ちが残るので、RETRY_MS 後より遅くはならない）。
   */
  override async alarm(): Promise<void> {
    await this.scope.refresh(this.now());
    prepareTelemetry(this.scope.env);
    let failed = false;
    // 読み書きの行は、見直し・送り待ちの書き戻し・そのほか（次のアラーム）に分けて数える
    this.meter.label("review");
    await this.afk.load();
    try {
      if (this.scope.floors.blocked) failed = true;
      else await this.planner.runDue();
    } catch (error) {
      failed = true;
      console.error("オーケストレーターのアラームの見直しが失敗しました", error);
      reportCaughtError(error, "alarm");
    }
    this.meter.label("outbox");
    try {
      await this.checkRetries.run(this.now());
      // 何度書いても落ちる記録の回数は、アラームのときだけ数える（出来事のたびの flush では数えない）
      await this.flushSafely({ countFailures: true });
      // 書けない状態から戻った印があれば、開いている Issue を全部見直しに積む（D1 が戻ったのが今の flush でも）
      this.meter.label("catch-up");
      try {
        await this.catchUp.run();
      } catch (error) {
        failed = true;
        console.error("書けない状態から戻った後の読み直しが失敗しました", error);
        reportCaughtError(error, "alarm");
      }
    } finally {
      this.meter.label("alarm");
      await this.scheduleAlarm(this.now(), failed);
      // 出来事などの合図はアラームで見直すので、オーケストレーターの中で動いた分は、ここでまとめて数える
      recordCoverage(this.scope.env, this.ctx);
    }
  }

  /**
   * Issue ごとの見直しの答えの控え（`GET /state` が返す）。番号の小さい順。
   * labelGaveUp: ラベルの写しの受け手が書くのをあきらめ、まだ後の写しで書き直していない写し（無ければ null）
   */
  planSnapshot(): Promise<(PlanView & { labelGaveUp: { seq: number; at: number } | null })[]> {
    return promiseOf(() => this.labels.withGaveUp(this.planner.views()));
  }

  /**
   * 毎時の突き合わせ。台帳に終わっていない回・解いていない人待ちがある Issue と、渡された Issue（開いていて合図のラベルがある）を、
   * 急がない見直しに積む。list（読めた一覧）を渡すと、変わっていない Issue は読み飛ばす
   */
  async planSweep(issues: readonly number[], list?: SweepList): Promise<SweepCount> {
    const now = this.now();
    const count = this.ctx.storage.transactionSync(() => this.planner.sweep(issues, now, list));
    if (count.swept > 0) await this.scheduleAlarm(now, false);
    return count;
  }

  /** 毎時の控えに動き出す時刻が無いとき、止まっている間なら書き直す（docs/design/console.md の「見直しが全部止まったこと」） */
  async restateStopped(): Promise<void> {
    const now = this.now();
    if (this.ctx.storage.transactionSync(() => this.planner.restateStopped(now)))
      await this.afterWrite(now);
  }

  /**
   * 毎時の控えに、今の休みを書き直す（docs/design/console.md の「休みのアカウントを再開する」）。
   * 口の登録を消しても休みは変わらないので、口を読み直してから、今も使うアカウントかを決め直す
   */
  async restateRests(): Promise<void> {
    await this.scope.refresh(this.now());
    return this.written((now) => this.accountRest.publish(now));
  }

  /**
   * 休みの Claude のアカウントを、持ち主が、休みの終わりを待たずに再開する（docs/design/routines.md）。
   * 待っている Issue の見直しと、休みで遅らせた起動の依頼も、同じトランザクションで早める
   */
  async resumeAccount(owner: string, account: string): Promise<Resumed> {
    await this.scope.refresh(this.now());
    if (isShadow(this.scope.env.DIRECTOR_MODE)) return "not-live";
    return this.written((now) => {
      if (!this.accountRest.resume(owner, account, now)) return "not-resting";
      this.fireFlow.sendAgain(owner, now);
      this.planner.wakeNow("account-resumed", now);
      return "resumed";
    }, true);
  }

  /** 書けない状態から戻ったときの追いつき（`GET /state` の `catchUp`） */
  catchUpStatus(): Promise<CatchUpView> {
    return promiseOf(() => this.catchUp.status());
  }

  /**
   * 起動を始めてよいかを決める（キューの受け手が `/fire` を呼ぶ前に聞く）。依頼は Issue・回・仕事の 3 つで一意。
   * もう起動した・あきらめた・その回をもう待っていない依頼は始めない。別の受け手が起動している間（FIRE_LEASE_MS）は後で受け直させる。
   */
  async beginFire(request: FireRequest): Promise<BeginFire> {
    const now = this.now();
    // 起動の札は、呼ぶたびに作り直す（起動し直しで、前の札を効かなくする）。オーケストレーターが持つのは SHA-256 だけ
    const launch = await newSecret();
    const begin = this.ctx.storage.transactionSync((): BeginFire =>
      this.fireFlow.begin(request, now, launch),
    );
    if (begin.go || begin.reason === "failed") await this.afterWrite(now);
    return begin;
  }

  /**
   * `/fire` を呼んだ結果を受ける。起動したら、セッションの ID を持つ。
   * 上限（429）なら、その口を待たせ、次の口が空いていればすぐ次の口でやり直す。どの口も待っていれば、いちばん早く空く時刻まで
   * 待ち、待つ間に期限切れで出し直さないよう期限を延ばす（失敗には数えない）。
   * 5xx・通信の失敗は口ごとに数え、同じ口で MAX_FIRE_FAILURES 回続くか、やり直しても無駄な応答なら、その口を使い切って次の口に移る。
   * どの口も使い切ったら、起動をあきらめて人の番にする。
   * 429・5xx が続き、最初に試みてから待つ長さの上限（MAX_FIRE_WAIT_MS）に達したときも、起動をあきらめて人の番にする。
   */
  fireResult(request: FireRequest, result: FireResult): Promise<FireOutcome> {
    return this.written((now) => this.fireFlow.result(request, result, now));
  }

  /**
   * 影のときに届いた起動の依頼を、呼ばずに捨てたことを残す（live の間に積まれ、影へ戻した後に届いた依頼）。
   * 依頼の状態は変えない（live に戻した後は、期限切れの出し直しが新しい回で頼み直す）。
   */
  dropFire(request: FireRequest): Promise<void> {
    return this.written((now) => this.fires.dropFire(request, now));
  }

  /**
   * ラベルの写しを書いてよいかを決める（写しの受け手が GitHub に書く前に聞く）。
   * 写しは見直しで決めた今の姿との差分なので、いちばん新しい写しだけを書けばよい。
   * もっと新しい写しがある・もう書いた写しは捨てさせる。同じ Issue の別の写しを書いている間（LABEL_LEASE_MS）は、後で受け直させる。
   */
  beginLabel(sync: LabelSync): Promise<BeginLabel> {
    return promiseOf(() => {
      return this.ctx.storage.transactionSync(() => this.labels.begin(sync, this.now()));
    });
  }

  /**
   * ラベルの写しを書き終えた（written: 書けた。書けなかったときは、書く手を空けるだけ）。
   * gaveUp: 受け手が、その写しを書くのをあきらめた（番号と時刻を残し、`GET /state` に出す）
   */
  async endLabel(sync: LabelSync, written: boolean, gaveUp = false): Promise<void> {
    const now = this.now();
    this.ctx.storage.transactionSync(() => this.labels.end(sync, written, gaveUp, now));
    await this.scheduleAlarm(now, false);
  }

  /** 実装の札を最後に付けた人・回の持ち主・仕組みが入れた担当者・回が動いているか（担当者を書く受け手が、書く前に聞く） */
  issueOwners(issue: number): Promise<IssueOwners> {
    return promiseOf(() => this.owners.of(issue, this.now()));
  }

  /** 受け手が、この人を Issue の担当者に入れる（書く前に知らせる） */
  placeAssignee(issue: number, login: string): Promise<void> {
    return promiseOf(() => this.owners.handoffs.place(issue, login, this.now()));
  }

  /** 受け手が、担当者を書く頼みを終えたか、あきらめた（AssignResult） */
  async assignSettled(issue: number, result: AssignResult): Promise<void> {
    this.ctx.storage.transactionSync(() => this.owners.handoffs.settle(issue, result, this.now()));
    await this.ensureAlarm();
  }

  /**
   * PR を Ready にする書き込みを、受け手があきらめた。Ready の失敗の人待ちに入り、見直す（今が人待ちなら入らない）
   */
  readyFailed(request: ReadyRequest): Promise<void> {
    return this.written((now) => this.planner.readyFailed(request, now));
  }

  /** 会話で進めた PR の頭の commit が、もう一度は Ready になっているか（Ready の受け手が、書く前に聞く） */
  wasReady({ pr, sha }: ReadyRequest): Promise<boolean> {
    return promiseOf(() => this.pulls.wasReady(pr, sha));
  }

  /** 会話で進めた PR を Ready にし終えた */
  noteReady({ pr, sha }: ReadyRequest): Promise<void> {
    return promiseOf(() => this.pulls.noteReady(pr, sha));
  }

  /**
   * セッションの ID から、そのセッションが今取っている回を引く（生存の知らせに Issue と回が無いとき、受け口が聞く）。
   * `/claim` で名乗った ID で、まだ終わりを受けておらず、台帳でその回がまだ動いているときだけ返す。
   */
  sessionRun(sessionId: string): Promise<{ issue: number; run: number } | null> {
    return promiseOf(() => this.planner.sessionRun(sessionId));
  }

  /** AI がこの Issue を進めているか（`POST /pull` が、Issue のブランチから人の PR を作る前。読むだけ） */
  heldByAi(issue: number): Promise<boolean> {
    return promiseOf(() => this.planner.heldByAi(issue));
  }

  /** 人待ちを起こした回（承認を待たずに分ける受け手が、案を出した回のままかを確かめる。読むだけ）。人待ちでなければ null */
  waitingRun(issue: number): Promise<number | null> {
    return promiseOf(() => this.planner.waitingRun(issue));
  }

  /** 人の名義の PR を作り直す行を、元を閉じる前に書く（docs/design/director.md の「人の名義の PR を作り直す途中」） */
  beginRemake(source: RemakeSource): Promise<Remake> {
    return this.written((now) => this.remakes.begin(source, now), true);
  }

  /** 作り直しの段階を進めるか、終える。進めない段階なら null */
  moveRemake(pr: number, to: RemakeMove): Promise<Remake | null> {
    return this.written((now) => this.remakes.move(pr, to, now));
  }

  /** 作り直しの途中の行（読むだけ） */
  remakesUnderway(): Promise<Remake[]> {
    return promiseOf(() => this.remakes.underway());
  }

  /** この PR が作り直しに関わり、承認なしで通してはいけなければ、元の PR の番号（読むだけ）。無ければ null */
  remakeHolding(pull: JudgedPull): Promise<number | null> {
    return promiseOf(() => this.remakes.holding(pull));
  }

  /**
   * Axiom へ流した数に足す（受け口は 1 回の受け取りにつき 1 回、受け手は 1 つの batch につき 1 回呼ぶ）。
   * 足す分が全部 0 なら書かない。負・整数でない値は 0 として扱う（core の axiomDelta）
   */
  axiomCount(delta: Partial<AxiomCounts>): Promise<void> {
    return promiseOf(() => this.axiom.add(delta));
  }

  /** Axiom へ流した数（`GET /state` の axiom の元）。まだ 1 度も足していなければ全部 0 */
  axiomCounts(): Promise<AxiomCounts> {
    return promiseOf(() => this.axiom.counts());
  }

  /**
   * 覚えている書き手の書き込みの権限（受け口が、GitHub に聞く前に聞く）。
   * 聞いてから PERMISSION_CACHE_MS の間（core の permissionFresh）なら true・false、覚えていない・古ければ null。
   */
  reviewerPermission(login: string): Promise<boolean | null> {
    return promiseOf(() => this.permissions.get(login, this.now()));
  }

  /** GitHub に聞けた書き手の書き込みの権限を覚える（聞いた時刻はオーケストレーターの時計） */
  rememberPermission(login: string, writer: boolean): Promise<void> {
    return promiseOf(() => this.permissions.remember(login, writer, this.now()));
  }

  /** 承認の要否が変わる変更（approval。`POST /recheck`）か、自動で始める範囲が広がる変更（start。`POST /starts`）を、まだ取っていなければ取る */
  takeChange(kind: ChangeKind, at: number): Promise<boolean> {
    return promiseOf(() => this.scope.takeChange(kind, at));
  }

  /** このリポジトリの PR に付くはずの門のチェックの名前（plan-gates.ts） */
  knownGates(): Promise<string[]> {
    return promiseOf(() => knownGates(this.meter.sql, this.now()));
  }

  /**
   * セッションが、回の持ち主として、まだ外へ送ってよいかを答える（`POST /owner`。読むだけ）。
   * ID ごとに、`/claim` で名乗った回のうち、いちばん新しく取ったものと、台帳から決める（止めた回は stale）。
   * `/claim` が返した回ごとの札で聞いたときは、その回で決める（札がその回のものでなければ null）。
   */
  owner(query: readonly string[] | OwnerByToken): Promise<OwnerAnswer | null> {
    return promiseOf(() =>
      "given" in query ? this.claims.ownerByToken(query) : this.planner.owner(query),
    );
  }

  /** 回ごとの札で、今の回かと、起動した口のアカウントを答える（`POST /usage`。読むだけ）。札がその回のものでなければ null */
  runAccount(query: OwnerByToken): Promise<ReturnType<AccountRestStore["runAccount"]>> {
    return promiseOf(() => this.accountRest.runAccount(query, this.claims.ownerByToken(query)));
  }

  /**
   * 回を取る（`POST /claim`）。取れるのは、その回の先の 1 つだけ（台帳の回の行と、回ごとに 1 行の記録で決める）。
   * 取れたら、その回だけに効く合言葉を返す。オーケストレーターには、比べるための形（SHA-256）だけを持つ。
   * launch: 起動の札で名乗ったときの、札の SHA-256（無ければ共有の合言葉で通した）
   */
  async claim(input: ClaimInput & { launch?: ArrayBuffer }): Promise<ClaimResult> {
    const issued = await newSecret();
    return this.written((now) => this.claims.claim(input, issued, now));
  }

  /** 止めている間に届いた `/claim` を記録だけする（回は取らせない） */
  notePausedClaim(input: ClaimInput & { launch?: ArrayBuffer }): Promise<void> {
    return this.written((now) => this.claims.notePaused(input, now));
  }

  /** 起動したセッションが、宛先が合わないので回を取らずに終えた（`POST /refuse`） */
  refuse(input: Refusal): Promise<RefuseResult> {
    return this.written((now) => {
      if (!this.claims.launchFits(input)) return "unauthorized";
      return this.planner.refuse(input.issue, input.run, now) ? "refused" : "stale";
    });
  }

  /** `GET /state` の afk */
  afkPeople(): ReturnType<AfkStore["people"]> {
    return this.afk.people(this.now());
  }

  /** `GET /state` の claimAuth */
  claimAuth(): Promise<ClaimAuthSummary> {
    return promiseOf(() => this.claims.authSummary());
  }

  /**
   * 終わりを受ける（`POST /done`）。合言葉が、その回に渡したものと合うかを、時間の差が出ない比べ方で確かめる。
   * 同じ終わり方を 2 回受けても答えは同じ（状態は 1 回しか変えない）。前に違う終わり方を受けていたら断る。回が古ければ断る。
   */
  async finish(input: DoneInput & { token: string }): Promise<FinishResult> {
    const given = await sha256(input.token);
    return this.written((now) => this.claims.finish(input, given, now));
  }

  /**
   * 終わりを受けられるかだけを答える（`POST /done` が AI の PR を作る前と、2 つめの見立てを聞く前。何も書かない）
   */
  async checkDone(input: DoneInput & { token: string }): Promise<DoneCheck> {
    return withAssessed(this.sql, input.issue, this.claims.check(input, await sha256(input.token)));
  }

  /**
   * 見直しと写しの受け手（review-threads.ts）が、レビューの書き手の書き込みの権限を知る。覚え（reviewerPermission）があればそれを使い（GitHub に聞かない）、
   * 無ければ読み取りのトークンで GitHub に聞き（fetchWriter。READ_TIMEOUT_MS）、聞けた答えを覚える。聞けなければ writer は null
   */
  async isWriter(login: string): Promise<WriterAnswer> {
    const cached = await this.reviewerPermission(login);
    if (cached !== null) return { writer: cached, asked: false };
    const writer = await fetchWriter(
      this.scope.env as unknown as ReadEnv,
      login,
      (input, init) => this.githubFetch(input, init),
      {
        timeoutMs: READ_TIMEOUT_MS,
        onRateLimit: (rate, source) => this.planner.sawRateLimit(rate, source),
      },
    );
    if (writer !== null) await this.rememberPermission(login, writer);
    return { writer, asked: true };
  }

  /** 見直しが GitHub を読む口（テストで偽の GitHub に差し替える） */
  protected githubFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return fetch(input, init);
  }

  /** 影でないときに、することを送る口（中身は dispatch.ts。テストで差し替える） */
  protected async dispatch(actions: Action[]): Promise<void> {
    await sendActions(this.scope.env, actions);
  }

  /** 数える包み */
  private get sql(): SqlExec {
    return this.meter.sql;
  }

  /** 口ごとの、この時間の幅に呼んだ回数と、待たせている仕事（`GET /state`。待たせる判断はアカウントの残りも含める） */
  firePorts(): Promise<FirePortView[]> {
    return promiseOf(() => this.fires.firePorts(this.now()));
  }

  /** アカウントごとの、この時間の幅に呼んだ回数・残り・待たせている仕事（`GET /state` の fireAccounts） */
  fireAccounts(): Promise<FireAccountView[]> {
    return promiseOf(() => this.fires.fireAccounts(this.now()));
  }

  /** 上限（429）の待ち（`GET /state`） */
  fireLimits(): Promise<FireLimits> {
    return promiseOf(() => this.fires.fireLimits(this.now()));
  }

  /** 記録を送り待ちに積む（中身は outbox.ts。テストで差し替える） */
  private enqueue(record: OutboxRecord): void {
    this.outbox.enqueue(record);
  }

  /** Approve 待ちの Issue（毎時のまとめが読む）。入った古い順 */
  approvalEntries(): Promise<ApprovalEntry[]> {
    return promiseOf(() => this.planner.approvals());
  }

  /**
   * 待ちの列と枠の数字（毎時のまとめが読む）。作業中・待ち・持ち主・上限は、着手の関門と同じ数え方
   * （plan_issues の番と枠の種類・作業中の Issue は回の持ち主・待ちの Issue は今の持ち主・リファインメントの枠を分ける）
   */
  queueStats(): Promise<QueueStats> {
    return promiseOf(() => this.planner.queueStats());
  }

  /**
   * 今日（UTC）の SQLite の読み書きの行と、上限に対する割合・しきい値（`GET /state` の `sqlUsage` と毎時のまとめが読む）。
   * 読むこと自体も今日の数えに入る
   */
  sqlUsage(): Promise<MeterUsage & { throttle: ThrottleView }> {
    return promiseOf(() => ({
      ...this.meter.usage(directorUsageLimitsOf(this.scope.env)),
      throttle: this.throttle.view(this.now()),
    }));
  }

  /**
   * 人待ちの Issue のうち、知らせる理由のもの（毎時のまとめが読む）。人待ちに入った古い順。
   * 影のときも返す（まとめの受け手が、影なら送らずに記録だけ残す）
   */
  humanEntries(): Promise<HumanEntry[]> {
    return promiseOf(() => this.humans.entries());
  }

  /**
   * その入り（id）が、まだ今の人待ちの入りか（DM の受け手が送る前に聞く）。人待ちから出た・入り直した後の古い知らせは
   * 送らない。再通知の ID（`:remind` 付き）は、印を外した入りの id で確かめる
   */
  isHumanEntry(issue: number, id: string): Promise<boolean> {
    return promiseOf(() => this.humans.isEntry(issue, id));
  }

  /** 影でないときに、DM の知らせを送る口（中身は slack.ts の sendNotices。テストで差し替える） */
  protected async notify(notices: (DmNotice | RestNotice)[]): Promise<void> {
    await sendNotices(this.scope.env, notices);
  }

  /** 積んだ記録を送り、D1 に書く（中身は outbox.ts。テストで差し替える） */
  private async flush(o: { countFailures?: boolean } = {}): Promise<void> {
    await this.outbox.flush(o);
  }

  /**
   * 今の時刻で 1 つのトランザクションに書き、書いた後の始末（afterWrite）をする。
   * rejudges: 待ちの重なりを判定し直しうる口。起き直した後は AFK の控えが空なので、先に読む
   */
  private async written<T>(write: (now: number) => T, rejudges = false): Promise<T> {
    if (rejudges) await this.afk.load();
    const now = this.now();
    const result = this.ctx.storage.transactionSync(() => write(now));
    await this.afterWrite(now);
    return result;
  }

  /**
   * 台帳に書いた後の続き。先にアラームを張り（D1 に書く間にオーケストレーターが作り直されても、見直しの待ちが残ったまま眠らない）、
   * 記録を D1 に書いてから、いちばん近い期限に掛け直す
   */
  private async afterWrite(now: number): Promise<void> {
    await this.ensureAlarm();
    await this.flushSafely();
    await this.scheduleAlarm(now, false);
  }

  /**
   * 見直しの待ち（plan_pending）・会話の PR を数える期限・チェックの判定の積み直しがあるのに、アラームが無いか、いちばん近いものより遅ければ、その時刻に掛け直す（早めるだけで、
   * 外さない・遅らせない）。期限が過ぎた待ちは、すぐ鳴る。オーケストレーターを作ったときと、台帳に書いた直後（D1 に書く前）に呼ぶ
   */
  private async ensureAlarm(): Promise<void> {
    // 追いつき待ちの印が残っていれば（印を立てた後に作り直された）、すぐ鳴らす
    const due = earliest(this.planner.nextWakeAt(), this.checkRetries.nextAt());
    const next = this.catchUp.mark() !== null ? this.now() : due;
    if (next === null) return;
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > next) await this.ctx.storage.setAlarm(next);
  }

  /**
   * 積んだ記録を送り、D1 に書く。書けなくても例外を投げない（出来事は受けたことにし、記録は残してアラームで書き直す）。
   * D1 に書けないときのログは d1Health.note が間隔を置いて出す。ほか（送る口に渡せないなど）は、ここで出す
   */
  private async flushSafely(o: { countFailures?: boolean } = {}): Promise<void> {
    try {
      await this.flush(o);
    } catch (error) {
      if (!(error instanceof D1WriteError))
        console.error("オーケストレーターの記録を送れませんでした", error);
    }
  }

  /**
   * アラームを、いちばん近い期限に掛け直す。期限も残った記録も無ければ外す。
   * 記録が残っているときは RETRY_MS 後より遅くしない。失敗の後は RETRY_MS 後に掛ける（期限が過ぎたままでも詰めて回さない）。
   */
  private async scheduleAlarm(now: number, failed: boolean): Promise<void> {
    const next = nextAlarmAt({
      now,
      failed,
      retryMs: RETRY_MS,
      drainMs: DRAIN_MS,
      nextDue: failed ? null : this.planner.nextWakeAt(),
      remind: this.humans.nextReminder(now),
      pacedUntil: this.outbox.pacedUntil,
      pending: this.outbox.hasPending(),
      unsent: () => !isShadow(this.scope.env.DIRECTOR_MODE) && this.humans.hasUnsent(),
      draining: this.outbox.draining,
      catchUp: !failed && this.catchUp.mark() !== null,
      checkRetry: this.checkRetries.nextAt(),
    });
    await (next === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(next));
  }

  static {
    // RPC の 1 回の呼び出し・alarm() の 1 回を合図として、終わりに読み書きの行を 1 回だけ書く
    meterMethods(Director.prototype, (self) => self.meter, ["now"]);
  }
}
