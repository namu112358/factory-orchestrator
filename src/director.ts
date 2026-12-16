import { DurableObject } from "cloudflare:workers";

import { expire, nextAlarm } from "./core/deadline.ts";
import {
  type FireRateLimit,
  type FireRequest,
  type LabelSync,
  type ReadyRequest,
} from "./core/dispatch.ts";
import {
  cutByOpposite,
  ECHO_KEEP_MS,
  echoUntil,
  expectedChanges,
  findEcho,
  type LabelChange,
} from "./core/echo.ts";
import { admit, openSlots } from "./core/gate.ts";
import { permissionFresh } from "./core/github.ts";
import { LABELS, OLD_LABELS } from "./core/labels.ts";
import { checkOrder } from "./core/order.ts";
import { readsCheck } from "./core/observe.ts";
import { statusOf } from "./core/label-of.ts";
import { plan, type Plan } from "./core/plan.ts";
import { ledgerOf, phaseOfState, type DirectorRows } from "./core/plan-shadow.ts";
import {
  isCurrentPull,
  revisionOf,
  revisionRun,
  type CheckFact,
  type PrFact,
  type PullFact,
  type ReviewFact,
  type RunDone,
} from "./core/pulls.ts";
import { runEnd, type RunEnd, type RunEndKind } from "./core/runs.ts";
import { combineOwner, ownerOf, type OwnerAnswer, type OwnerClaim } from "./core/owner.ts";
import {
  EMPTY_OWNER,
  noteOwner,
  ownerOf as runOwnerOf,
  type OwnerRecord,
  type People,
} from "./core/person.ts";
import { candidatePorts, fireRetryDelay, pickPort, portSpent } from "./core/ports.ts";
import {
  awaitingFire,
  claimRun,
  finishRun,
  fireFailed,
  fireStarted,
  fireWaitedTooLong,
  fireWaitLimit,
  holdForFire,
  jobOf,
  labelsFit,
  outcomeFits,
  postponeStart,
  type ClaimInput,
  type DoneInput,
  type DoneOutcome,
} from "./core/run.ts";
import type { PreReview } from "./core/prereview.ts";
import { APPROVAL_REMIND_MS } from "./core/rules.ts";
import {
  humanReason,
  type ApprovalEntry,
  type DmNotice,
  type HumanEntry,
  type HumanReason,
  type QueueStats,
  queueStats,
} from "./core/slack.ts";
import { sameState } from "./core/step.ts";
import { decide, initialState } from "./core/turn.ts";
import type { Relabel } from "./core/reconcile.ts";
import type {
  Action,
  IssueState,
  Job,
  StatusLabel,
  Step,
  Turn,
  TurnEvent,
  Work,
} from "./core/types.ts";
import { sendActions } from "./dispatch.ts";
import {
  PlanEngine,
  type PlanReviewRecord,
  type PlanView,
  type RunEndRecord,
} from "./director-plan.ts";
import type { BoardSnapshot } from "./core/board.ts";
import { engineOf, type Engine } from "./core/plan-ledger.ts";
import { namingOf } from "./naming.ts";
import {
  MAX_SHADOW_CALLS,
  MAX_SHADOW_CALLS_PER_HOUR,
  MAX_SHADOW_ISSUES,
  planShadowOn,
  readObserved,
  type ShadowEnv,
  type ShadowRead,
} from "./plan-shadow.ts";
import { limitsOf, portBookOf, refineLimitOf } from "./ports.ts";
import { repositoryOf } from "./repository.ts";
import { sendNotices } from "./slack.ts";

/** 写しが待ちのラベル（status:ready か refine）を付けるものか */
const waitLabel = (add: readonly string[]): boolean =>
  add.includes(LABELS.ready) || add.includes(LABELS.refine);

/** 指揮は 1 つだけ。受け口も `/state` も、この名前の指揮を使う */
export const DIRECTOR_NAME = "main";

/** 記録を D1 に書けなかったとき・アラームの処理が失敗したときに、次のアラームを掛ける間 */
export const RETRY_MS = 60_000;

/**
 * 指揮に渡す出来事。deliveryId で重複を捨てる。
 * change: Issue のラベルの出来事の中身（ラベルと向き）。係が写すと覚えた書き込みと同じ中身なら、こだまとして受け流す（core/echo.ts）。
 * pull: PR・チェック・レビューの事実（core/pulls.ts）。台帳の pulls と、D1 の実体・事実の表に書く（番の判定より先に）。
 * event が null のときは、事実だけを書き、番は動かさない（番の出来事にならない出来事。issue は、引けなければ 0）。
 * receivedAt: 受け口が受けた時刻（PR の版を最初に見た時刻に使う。無ければ指揮の時刻）
 */
export type Delivery = {
  deliveryId: string;
  issue: number;
  event: TurnEvent | null;
  change?: LabelChange;
  /** Issue の出来事の人（回の持ち主を決める。Issue #125。core/person.ts）。こだまとして受け流した出来事では読まない */
  people?: People;
  pull?: PrFact;
  receivedAt?: number;
};

/** 出来事を受けた答え。duplicate: 同じ配送の ID を前に受けた・accepted: 状態が変わった */
export type ReceiveResult = { duplicate: boolean; accepted: boolean };

/** 送り待ちの「すること」を送る 1 区切りの行の数（キューの sendBatch は 1 回に 100 件まで） */
const DISPATCH_CHUNK = 50;

/** 起動の手が空いた時間。この間に同じ依頼が来たら、後で受け直す（同じ依頼で `/fire` を 2 回呼ばない） */
export const FIRE_LEASE_MS = 2 * 60_000;

/** ラベルを写す手が空いた時間。この間に同じ Issue の別の写しが来たら、後で受け直す（写しを 1 つずつ書く） */
export const LABEL_LEASE_MS = 3 * 60_000;

/**
 * 起動を始めてよいか。go のときは、この試みの ID（attemptId。結果を渡すときに添える）と、起動の口の名前（port。
 * core/ports.ts。回の持ち主の口の並びか既定の口の並びのうち、次に試す口。Issue #125・#128）を返す。受け手は、口の名前から URL と
 * トークンを引く（指揮は値を持たない）。
 * fired: もう起動した・failed: あきらめた・stale: その回はもう待っていない・
 * busy: 別の受け手が起動している・待っている・どの口も起動の上限（429）で待っている（retryAfterSeconds 秒後に受け直す）。
 * 回の持ち主の口も既定の口も無い・どの口も使い切ったなら、起動せずに人の番にして failed を返す
 */
export type BeginFire =
  | { go: true; attemptId: string; port: string }
  | { go: false; reason: "fired" | "failed" | "stale" }
  | { go: false; reason: "busy"; retryAfterSeconds: number };

/**
 * `/fire` を呼んだ結果（受け手が渡す）。calledAt: 呼んだ時刻・httpStatus: 応答の状態（通信の失敗は null）・
 * attemptId: beginFire が返した試みの ID（その試みの記録に結果を書く。無ければ別の行にする）・
 * port: 呼んだ起動の口の名前（beginFire が返したもの。429 を口ごとに数える。Issue #125）・
 * rateLimit: 答えの上限に関わるヘッダー（core/dispatch.ts の fireRateLimit。応答を受けたときだけ。Issue #186）
 */
export type FireResult = (
  | { kind: "fired"; sessionId: string | null; sessionUrl: string | null }
  | { kind: "rate-limited"; delaySeconds: number }
  | { kind: "error"; retryable: boolean }
) & {
  calledAt: number;
  httpStatus: number | null;
  attemptId?: string;
  port?: string;
  rateLimit?: FireRateLimit;
};

/**
 * ラベルの写しを書いてよいか。stale: もっと新しい写しがある・もう書いた（受け取って捨てる）・
 * busy: 同じ Issue の別の写しを書いている（retryAfterSeconds 秒後に受け直す）
 */
export type BeginLabel =
  | { go: true }
  | { go: false; reason: "stale" }
  | { go: false; reason: "busy"; retryAfterSeconds: number };

/**
 * Issue ごとの写しの様子（突き合わせが読む）。writtenAt: いちばん新しい写しを GitHub に書き終えた時刻（まだなら null）。
 * ready: いちばん新しい写しが待ちのラベル（status:ready か refine）を付けるもの（整え終えたとき・人の番から待ちに戻したときの写し）か。
 * gaveUp: 受け手が書くのをあきらめた写しのうち、まだ後の写しで書き直していないもの（番号とあきらめた時刻。無ければ null）
 */
export type LabelStatus = {
  issue: number;
  seq: number;
  writtenSeq: number;
  writtenAt: number | null;
  ready: boolean;
  gaveUp: { seq: number; at: number } | null;
};

/** 結果を受けた答え。gaveUp: 起動をあきらめて人の番にした・delaySeconds: やり直すまで待つ秒数（やり直さなければ null） */
export type FireOutcome = { gaveUp: boolean; delaySeconds: number | null };

/**
 * 回を取った答え。取れたときだけ、仕事の種類と、その回だけに効く合言葉と、ブランチの名前を決める材料（回の持ち主と今ある PR の
 * ブランチ。core/naming.ts の claimBranch）を返す
 */
export type ClaimResult =
  | { claimed: false }
  | {
      claimed: true;
      job: Job;
      token: string;
      /** 回の持ち主のログイン名（分からなければ null。Issue #125） */
      owner?: string | null;
      /** その Issue の開いている PR のブランチ（いちばん新しい PR。無ければ null） */
      pullRef?: string | null;
    };

/**
 * 終わりを受けた答え。unauthorized: 合言葉が合わない・stale: 回が古い・conflict: 前に違う終わり方を受けた・
 * mismatch: 終わり方が、回を取ったときの仕事に合わない（例: 整えの回の pr-created。受けないので、Routine は failed で呼び直せる）
 */
export type FinishResult =
  | { ok: true; outcome: DoneOutcome }
  | { ok: false; reason: "unauthorized" | "stale" | "conflict" | "mismatch" };

/** 番の移り・することを D1 に書くまで、指揮の中に溜めておく記録 */
type OutboxRecord =
  /** plan の見直し（Issue #136。D1 の plan_shadow に engine = plan で書く） */
  | PlanReviewRecord
  /** plan の回の終わり（期限切れ・起動の失敗・止めた。D1 の runs だけに書く） */
  | RunEndRecord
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
      /** 指揮が処理した時刻（指揮の時計）。at は出来事の時刻なので、処理した順と食い違うことがある */
      processedAt?: number;
      /** 移った後の次の仕事（無い古い記録は implement として扱う） */
      work?: Work;
      /** この移りで終わった回（core/runs.ts の runEnd。D1 の runs に書く。無い古い記録は書かない） */
      ended?: RunEnd;
    }
  | {
      kind: "action";
      id: string;
      action: Action;
      reason: string;
      deliveryId: string | null;
      at: number;
      processedAt?: number;
      /** 判定した時に影だったか（無い古い記録は影として扱い、送らない） */
      shadow?: boolean;
      /** 起動の依頼の回の持ち主（Issue #125。D1 の director_actions.owner・runs.owner。分からない・起動でなければ無い） */
      owner?: string | null;
    }
  | {
      kind: "fire";
      issue: number;
      run: number;
      job: Job;
      status: "fired" | "failed";
      sessionId: string | null;
      failures: number;
      at: number;
      /** 起動したときの、/fire を呼んだ時刻（D1 の runs.fired_at。無い古い記録は at） */
      firedAt?: number;
      /** false: 起動の失敗の数を runs に書かない（あきらめたが、番が先へ進んでいた回。無ければ書く） */
      countFailures?: boolean;
    }
  | {
      /**
       * `/fire` を 1 回呼んだ（やり直しも 1 回ずつ）。呼ぶ前に result を null で書き、結果を受けたら同じ id の行に書く。
       * 結果が届かなかった（受け手が落ちた）試みは、null のまま残る。
       * at は、呼ぶ前は始めてよいと決めた時刻、結果を受けたら受け手が /fire を呼んだ時刻（D1 の called_at を書き直す。
       * runs.fired_at と queries/rebuild-runs.sql の fired_at が同じ値になるように。Issue #96）
       */
      kind: "fire-attempt";
      id: string;
      issue: number;
      run: number;
      job: Job;
      result: "fired" | "rate-limited" | "error" | "fatal" | "dropped-shadow" | null;
      httpStatus: number | null;
      retryAfterSeconds: number | null;
      sessionId: string | null;
      at: number;
      /** 呼んだ起動の口の名前（Issue #125。無い古い記録・口が決まらなかった試みは無い） */
      port?: string | null;
      /** 呼ばずに決めた結果の理由（no-routine: 回の持ち主の口も既定の口も無い。Issue #125） */
      detail?: "no-routine";
      /**
       * 答えの上限に関わるヘッダー（許可リストに合ったものの JSON）・残りの回数・上限が戻る時刻（ミリ秒）。
       * 応答を受けなかった試み・無い古い記録は無い（D1 は NULL。Issue #186）
       */
      rateLimitHeaders?: string | null;
      rateLimitRemaining?: number | null;
      rateLimitResetAt?: number | null;
    }
  | {
      /** `/claim` を受けた（取れなかった呼び出しも残す） */
      kind: "claim";
      id: string;
      issue: number;
      run: number;
      job: Job | null;
      claimed: boolean;
      /** 呼んだセッションが名乗った ID（無ければ null） */
      sessionId?: string | null;
      at: number;
    }
  | {
      /** 合言葉が合った `/done` を受けた */
      kind: "done";
      id: string;
      issue: number;
      run: number;
      outcome: DoneOutcome;
      result: "accepted" | "duplicate" | "stale" | "conflict" | "mismatch";
      /** push の前のレビューの結果（Issue #68。形の合う項目だけ。無ければ持たない。前に積んだ記録にも無い） */
      prereview?: PreReview;
      at: number;
    }
  | {
      /** 係の書き込みのこだまとして受け流した（D1 の github_events.ignored を echo にする） */
      kind: "echo";
      deliveryId: string;
    }
  | {
      /** PR の今の姿（D1 の pull_requests。updated_at が新しいときだけ書き直す） */
      kind: "pull";
      fact: PullFact;
    }
  | {
      /** PR の版（D1 の pr_revisions。差分の大きさは、分かったときに埋める） */
      kind: "revision";
      pr: number;
      sha: string;
      seq: number;
      issue: number | null;
      run: number | null;
      additions: number | null;
      deletions: number | null;
      changedFiles: number | null;
      firstSeenAt: number;
    }
  | {
      /** 終わったチェック（D1 の check_results。足すだけ） */
      kind: "check";
      fact: CheckFact;
    }
  | {
      /** 出したレビュー（D1 の reviews。足すだけ） */
      kind: "review";
      fact: ReviewFact;
    }
  | {
      /**
       * 影の間に人の番に入った Issue の、送らなかった知らせ（Issue #71。D1 の slack_notices に skipped で残す）。
       * live のときは積まない（知らせは human_entries から送り、結果はキューの受け手が残す）
       */
      kind: "notice";
      id: string;
      issue: number;
      reason: HumanReason;
      at: number;
    }
  | {
      /**
       * Approve 待ちに入った（Issue #122。D1 の approval_waits に 1 行を作る）。from: 入る前の番（outside か、期限切れの人の番から戻した human）。
       * at は出来事の時刻（期限は持たないので、待ち時間は出来事の時刻どうしで数える）
       */
      kind: "approval-enter";
      id: string;
      issue: number;
      pr: number | null;
      sha: string | null;
      from: Turn;
      reason: string;
      at: number;
    }
  | {
      /** Approve 待ちを出た（D1 の approval_waits の同じ行に、出た時刻・理由・出た先の番を書く） */
      kind: "approval-leave";
      id: string;
      to: Turn;
      reason: string;
      at: number;
    }
  | {
      kind: "stale";
      id: string;
      issue: number;
      eventType: TurnEvent["type"];
      eventAt: number;
      lastAt: number;
      deliveryId: string;
      at: number;
    };

/** 影の 1 行の元（Issue #133） */
type ShadowRow = {
  issue: number;
  cause: string;
  outcome: ShadowRead["outcome"];
  detail: string | null;
  calls: number;
  p: Plan | null;
  rows: DirectorRows | null;
  status?: { name: string; category: string } | null;
};

type FireRow = {
  status: "pending" | "fired" | "failed";
  lease_until: number | null;
  failures: number;
  started_at: number | null;
  updated_at: number;
};

type LabelRow = {
  seq: number;
  written_seq: number;
  written_at: number | null;
  lease_seq: number | null;
  lease_until: number | null;
};

type ClaimRow = { token_hash: string; job: Job; outcome: DoneOutcome | null };

type EchoRow = {
  id: number;
  label: string;
  action: "labeled" | "unlabeled";
  from_at: number;
  until_at: number;
};

type IssueRow = {
  issue: number;
  turn: Turn;
  deadline: number | null;
  expired: number;
  stalled: number | null;
  run: number;
  claimed: number;
  waiting_since: number | null;
  work: string | null;
  fixes: number | null;
  ci_sha: string | null;
  review_sha: string | null;
  passed: number | null;
  expired_human: number | null;
};

/** Approve 待ち（外の番で、頭の commit で両方が通り、Ready にした後。Issue #122）か */
const awaitingApproval = (state: IssueState): boolean => state.turn === "outside" && state.passed;

/** 影かどうか。設定の値（`DIRECTOR_MODE`）が "live" のときだけ影でない。ほかの値・値が無いときは影 */
export function isShadow(mode: string | undefined): boolean {
  return mode !== "live";
}

const toState = (row: IssueRow): IssueState => ({
  issue: row.issue,
  turn: row.turn,
  deadline: row.deadline,
  expired: row.expired,
  stalled: row.stalled ?? 0,
  run: row.run,
  claimed: row.claimed === 1,
  waitingSince: row.waiting_since,
  // 列を足す前からある行・知らない値は、実装として読む
  work: row.work === "refine" || row.work === "fix" ? row.work : "implement",
  // 列を足す前からある行は、直しの回数 0・Approve 待ちでない
  fixes: row.fixes ?? 0,
  ciSha: row.ci_sha ?? null,
  reviewSha: row.review_sha ?? null,
  passed: row.passed === 1,
  // 列を足す前からある行は 0（係が戻さない。人が needs:help を外す）
  expiredHuman: row.expired_human === 1,
});

/**
 * 指揮。Issue ごとの状態（番・期限・期限切れの回数・回の番号）を SQLite に持つ。
 * 判定は src/core/ の関数（decide・expire・admit・nextAlarm）を呼ぶだけで、ここには書かない。
 * 状態と「書くはずの記録」は 1 つのトランザクションで SQLite に入れ、その後で D1 に書く。
 * D1 に書けなかった記録は SQLite に残り、次の出来事かアラームで書き直す（D1 の側は id で重複を捨てる）。
 */
export class Director extends DurableObject<Env> {
  private flushing = false;
  /** 影の見直し（Issue #133）を 1 つずつ流す鎖。PLAN_SHADOW が "1" でなければ使わない */
  private shadowing: Promise<void> = Promise.resolve();
  /** 今の姿を読んで決める形（Issue #136。DIRECTOR_ENGINE が "plan" のときだけ使う） */
  private readonly planner: PlanEngine;
  /** 決め方を切り替えた直後（アラームを掛け直す） */
  private switched = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.planner = new PlanEngine({
      sql: ctx.storage.sql,
      env: () => this.env,
      now: () => this.now(),
      transaction: (fn) => this.ctx.storage.transactionSync(fn),
      enqueue: (record) => this.enqueue(record),
      shadow: () => isShadow(this.env.DIRECTOR_MODE),
      limits: () => limitsOf(this.env),
      naming: () => namingOf(this.env),
      nextLabelSeq: (issue) => this.nextLabelSeq(issue, false),
      currentOwner: (issue) => this.currentOwner(issue),
      runOwner: (issue) => this.runOwner(issue),
      fixRunOwner: (issue) => this.fixRunOwner(issue),
      knownRefs: (issue) => this.knownRefs(issue),
      directorRows: (issue) => this.directorRows(issue),
      enterHuman: (issue, why, now) => this.enterHumanWith(issue, why, now),
      githubFetch: (input, init) => this.githubFetch(input, init),
    });
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS issues (
        issue INTEGER PRIMARY KEY,
        turn TEXT NOT NULL,
        deadline INTEGER,
        expired INTEGER NOT NULL,
        run INTEGER NOT NULL,
        claimed INTEGER NOT NULL,
        waiting_since INTEGER
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        delivery_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS issue_clock (
        issue INTEGER PRIMARY KEY,
        last_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fires (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        job TEXT NOT NULL,
        status TEXT NOT NULL,
        lease_until INTEGER,
        failures INTEGER NOT NULL,
        session_id TEXT,
        session_url TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (issue, run, job)
      );
      CREATE TABLE IF NOT EXISTS claims (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        job TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        outcome TEXT,
        done_at INTEGER,
        PRIMARY KEY (issue, run)
      );
      CREATE TABLE IF NOT EXISTS labels (
        issue INTEGER PRIMARY KEY,
        seq INTEGER NOT NULL,
        written_seq INTEGER NOT NULL DEFAULT 0,
        written_at INTEGER,
        lease_seq INTEGER,
        lease_until INTEGER
      );
      -- 係が写すと覚えたラベルの変更（Issue #70。こだまを中身で見分ける。core/echo.ts）。
      -- from_at〜until_at の間に GitHub で起きた、同じ Issue・ラベル・向きの出来事を、1 つだけこだまとして受け流す
      -- （受け流したら matched_delivery を埋める）。confirmed: 受け手が本当に外したと知らせた（外す変更だけ）
      CREATE TABLE IF NOT EXISTS echo_expected (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        label TEXT NOT NULL,
        action TEXT NOT NULL,
        from_at INTEGER NOT NULL,
        until_at INTEGER NOT NULL,
        matched_delivery TEXT,
        confirmed INTEGER NOT NULL DEFAULT 0,
        UNIQUE (issue, seq, label, action)
      );
      -- 指揮に届いたいちばん新しいラベルの出来事（人の操作もこだまも）の、Issue に付いているラベルの一覧（Issue #70）。
      -- labels は小文字の名前の JSON の配列。at は、その出来事が GitHub で起きた時刻（古い出来事では上書きしない）。
      -- 付いていると知っているラベルを付ける写しは、こだまを覚えない（core/echo.ts の expectedChanges）
      CREATE TABLE IF NOT EXISTS issue_labels (
        issue INTEGER PRIMARY KEY,
        labels TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      -- PR ごとの台帳（Issue #79）。issue: ブランチから引いた Issue（引けなければ NULL）・head_sha: 頭の commit・
      -- open: 開いているか（1・0）・at: 書き直しに使った出来事の updated_at（古い出来事では書き直さない）。
      -- Issue の今の PR は、いちばん新しい（番号の大きい）開いた PR。今の PR でない PR が閉じても、番は動かさない。
      -- 直しの回数・合否の通った commit（issues の fixes・ci_sha・review_sha・passed）は、まだ issues の行にある（移すのは別の Issue）
      CREATE TABLE IF NOT EXISTS pulls (
        pr INTEGER PRIMARY KEY,
        issue INTEGER,
        head_sha TEXT,
        open INTEGER NOT NULL,
        at INTEGER
      );
      -- 指揮が見た PR の版（D1 の pr_revisions の seq・run・最初に見た時刻を、ここで 1 度だけ決める）
      CREATE TABLE IF NOT EXISTS pull_revisions (
        pr INTEGER NOT NULL,
        sha TEXT NOT NULL,
        seq INTEGER NOT NULL,
        issue INTEGER,
        run INTEGER,
        first_seen_at INTEGER NOT NULL,
        PRIMARY KEY (pr, sha)
      );
      -- 人の番の入り（Issue #71）。人の番にいる Issue ごとに 1 行。人の番に入るたびに作り直し、出たら消す。
      -- id: 入りごとの ID（DM の知らせの ID。配り直しでも同じ）・reason: 知らせる理由（core/slack.ts。NULL は知らせない）・
      -- since: 入った時刻（指揮の時計）・pr: 入った時の Issue の PR（無ければ NULL）・
      -- queued: DM の知らせをキューに渡したか（1: 渡した・送らないと決めた。0: まだ。渡せなければ次の書き込みで渡し直す）
      CREATE TABLE IF NOT EXISTS human_entries (
        issue INTEGER PRIMARY KEY,
        id TEXT NOT NULL,
        reason TEXT,
        since INTEGER NOT NULL,
        pr INTEGER,
        queued INTEGER NOT NULL
      );
      -- Approve 待ちの入り（Issue #122）。Approve 待ち（外の番で passed）にいる Issue ごとに 1 行。入るたびに作り直し、出たら消す。
      -- id: 入りごとの ID（D1 の approval_waits の行と、24 時間の DM の知らせの ID）・since: 入った時刻（指揮の時計）・
      -- pr・sha: Ready にした PR と頭の commit・remind_at: DM を送る時刻（since + APPROVAL_REMIND_MS）・
      -- queued: DM の知らせをキューに渡したか（1: 渡した・影なので送らないと決めた。0: まだ）
      CREATE TABLE IF NOT EXISTS approval_entries (
        issue INTEGER PRIMARY KEY,
        id TEXT NOT NULL,
        since INTEGER NOT NULL,
        pr INTEGER,
        sha TEXT,
        remind_at INTEGER NOT NULL,
        queued INTEGER NOT NULL
      );
    `);
    // 前からある指揮の表に、列を足す（行は壊さない）。
    // fires.started_at: 最初に起動を試みた時刻（無い行は、次に起動を始めるときに埋める。それまでは updated_at で数える）
    // issues.stalled: 着手した後に黙った期限切れの回数（無い行は 0）
    // claims.session_id: 回を取ったセッションが名乗った ID（生存の知らせを、Issue と回に結ぶ）
    // issues.work: 次に起動する仕事（refine・implement・fix。無い行は implement）
    // labels.ready: いちばん新しい写しが待ちのラベル（status:ready か refine）を付けるものか（整え終えたとき・人の番から待ちに戻したときの写し。無い行は 0）
    // issues.fixes: 今の PR で起動した直しの回数（無い行は 0）
    // issues.ci_sha・review_sha: 外の番で CI・Pullfrog の合否が通った PR の頭の commit（無い行は NULL）
    // issues.passed: 外の番で両方が同じ commit で通り、PR を Ready にして Approve を待っているか（無い行は 0）
    const addColumn = (table: string, column: string, type: string) => {
      const columns = ctx.storage.sql.exec(`SELECT * FROM ${table} LIMIT 0`).columnNames;
      if (!columns.includes(column)) {
        ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    };
    addColumn("fires", "started_at", "INTEGER");
    addColumn("issues", "stalled", "INTEGER NOT NULL DEFAULT 0");
    addColumn("claims", "session_id", "TEXT");
    addColumn("issues", "work", "TEXT NOT NULL DEFAULT 'implement'");
    addColumn("labels", "ready", "INTEGER NOT NULL DEFAULT 0");
    addColumn("issues", "fixes", "INTEGER NOT NULL DEFAULT 0");
    addColumn("issues", "ci_sha", "TEXT");
    addColumn("issues", "review_sha", "TEXT");
    addColumn("issues", "passed", "INTEGER NOT NULL DEFAULT 0");
    // issues.expired_human: 係が期限切れで人の番にしたか（Issue #122。チェックが通れば係が Approve 待ちに戻す）。
    // 今ある行は 0 のまま（埋めない）。入りの理由が期限切れでも、その後に人が needs:answer を足したかを台帳から見分けられないため。
    // 前から人の番にいる行は、今までどおり人が needs:help を外して戻す
    addColumn("issues", "expired_human", "INTEGER NOT NULL DEFAULT 0");
    // labels.gave_up_seq・gave_up_at: 受け手が書くのをあきらめた、いちばん新しい写しの番号と時刻（無い行は NULL）
    addColumn("labels", "gave_up_seq", "INTEGER");
    addColumn("labels", "gave_up_at", "INTEGER");
    // outbox.dispatched: 「すること」を送ったか（1: 送った・0: 送らない記録・NULL: まだ決めていない。前からある行は NULL）。
    // 送るのを D1 に書くのより先に、送り待ちの量に依らず済ませる（Issue #79。flush）
    addColumn("outbox", "dispatched", "INTEGER");
    // pulls.head_ref: PR のブランチの名前（Issue #125。直しの回の /claim に、今ある PR のブランチを返す。無い行は NULL）
    addColumn("pulls", "head_ref", "TEXT");
    // 変更を求めるレビューの書き手について、GitHub に聞いた書き込みの権限（Issue #118）。login は小文字。
    // writer: 書き込みの権限があるか（1・0）・asked_at: 聞いた時刻（指揮の時計）。PERMISSION_CACHE_MS の間は聞き直さない。
    // 聞けなかった（上限・誤り）ことは覚えない（次のレビューで聞き直す）
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS reviewer_permissions (
        login TEXT PRIMARY KEY,
        writer INTEGER NOT NULL,
        asked_at INTEGER NOT NULL
      );
      -- 回の持ち主の材料（Issue #125。core/person.ts）。Issue ごとに 1 行。
      -- marked_by・marked_at: 着手の札（implement:auto・refine）を最後に付けた人と、その出来事が GitHub で起きた時刻・
      -- assignee: 担当者の 1 人め・author: Issue を作った人・seen_at: assignee・author を書いた出来事の時刻・
      -- run_owner: 今の回を起動したときの持ち主（作業中の数を、人ごとに数えるのに使う）
      CREATE TABLE IF NOT EXISTS issue_owners (
        issue INTEGER PRIMARY KEY,
        marked_by TEXT,
        marked_at INTEGER,
        assignee TEXT,
        author TEXT,
        seen_at INTEGER,
        run_owner TEXT
      );
      -- 起動の口ごとの上限（Issue #125）。口（core/ports.ts の口の名前）が 429 を返したら、limited_until まで、その口の起動を
      -- 待たせる（ほかの口の起動は止めない）
      CREATE TABLE IF NOT EXISTS fire_ports (
        port TEXT PRIMARY KEY,
        limited_until INTEGER NOT NULL
      );
      -- 起動の依頼ごと・口ごとの失敗（Issue #128）。failures: その口で続いた 5xx・通信の失敗の数・spent: その口をこの依頼で
      -- 使い切った（やり直しても無駄な答え・続く 5xx。1 なら次の口に移る）。依頼が終わったら（起動した・あきらめた・
      -- その回をもう待っていない）消す
      CREATE TABLE IF NOT EXISTS fire_port_tries (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        job TEXT NOT NULL,
        port TEXT NOT NULL,
        failures INTEGER NOT NULL,
        spent INTEGER NOT NULL,
        PRIMARY KEY (issue, run, job, port)
      );
    `);
    this.planner.init();
  }

  /** 今の時刻。指揮が時計を読むのはここだけ（テストで差し替える） */
  protected now(): number {
    return Date.now();
  }

  /**
   * 今の決め方（設定 DIRECTOR_ENGINE。Issue #136）。前に動いた決め方と違えば、切り替えの手当てをする（今の決まり → plan:
   * plan の台帳を捨て、終わっていない Issue をすぐ見直す。plan → 今の決まり: 今の決まりの回の番号を plan の回まで上げる）。
   * トランザクションの中で呼ぶ
   */
  private engine(): Engine {
    const engine = engineOf((this.env as unknown as { DIRECTOR_ENGINE?: string }).DIRECTOR_ENGINE);
    const last = this.planner.lastEngine();
    if (last !== engine) {
      if (engine === "plan") this.planner.enterPlan(this.now());
      else if (last === "plan") this.planner.leavePlan();
      this.planner.noteEngine(engine);
      this.switched = true;
    }
    return engine;
  }

  /** plan のときか（トランザクションを開いて確かめる）。切り替えた直後なら、アラームを掛け直す（見直しを流すため） */
  private planning(): boolean {
    const plan = this.ctx.storage.transactionSync(() => this.engine() === "plan");
    if (this.switched) {
      this.switched = false;
      this.ctx.waitUntil(this.scheduleAlarm(this.now(), false));
    }
    return plan;
  }

  /**
   * 出来事を受ける。同じ配送の ID は 2 回めを捨てる（状態もすることも変えない）。
   * 係が写したラベルのこだま（覚えた書き込みと同じ中身の出来事。core/echo.ts）は、状態を変えずに受け流し、D1 の
   * github_events.ignored を echo にする（送り手では見分けない。Issue #70）。
   * Issue ごとの最後の時刻より古い出来事（core/order.ts）は、状態を変えずに記録（director_stale_events）だけ残す。
   * 番を決めた後、関門を回し、いちばん近い期限にアラームを掛け直す。
   */
  async receive(delivery: Delivery): Promise<ReceiveResult> {
    if (this.planning()) return this.receivePlan(delivery);
    const now = this.now();
    const result = this.ctx.storage.transactionSync((): ReceiveResult => {
      const seen = this.sql.exec(
        "SELECT 1 FROM deliveries WHERE delivery_id = ?",
        delivery.deliveryId,
      );
      if (seen.toArray().length > 0) return { duplicate: true, accepted: false };
      this.sql.exec(
        "INSERT INTO deliveries (delivery_id, received_at) VALUES (?, ?)",
        delivery.deliveryId,
        now,
      );
      if (delivery.pull) this.notePull(delivery.pull, delivery.receivedAt ?? now);
      // 事実だけの出来事（番の出来事にならない）は、番を動かさない
      const event = delivery.event;
      if (event === null) return { duplicate: false, accepted: false };
      if (delivery.change) this.noteLabel(delivery, delivery.change, event.at);
      // 係が写したラベルのこだまは、順の決まりより先に受け流す（遅れて届いても、状態を変えない。lastAt も動かさない）
      if (delivery.change && this.takeEcho(delivery, delivery.change, event.at)) {
        this.enqueue({ kind: "echo", deliveryId: delivery.deliveryId });
        return { duplicate: false, accepted: false };
      }
      // 人の操作として通す。同じラベルで向きの逆の、まだこだまの来ていない覚えの間を、この出来事の時刻までに縮める
      if (delivery.change) this.cutEchoes(delivery.issue, cutByOpposite(delivery.change, event.at));
      // 回の持ち主の材料を覚える（こだまは上で受け流したので、係が写した札は持ち主にしない。Issue #125）
      if (delivery.people) this.notePeople(delivery.issue, delivery.people, event.at);
      // 前の PR が閉じても、今の（いちばん新しい開いた）PR が開いていれば、番を動かさない（Issue #79）
      if (
        event.type === "pr-closed" &&
        delivery.pull?.kind === "pull" &&
        !this.isCurrentPull(delivery.pull)
      ) {
        return { duplicate: false, accepted: false };
      }
      // 順に意味のある出来事は、Issue ごとの最後の時刻より古ければ、状態を変えずに記録だけ残す（core/order.ts）
      const lastAt = this.lastAt(delivery.issue);
      const order = checkOrder(lastAt, event);
      if (order.stale) {
        this.enqueue({
          kind: "stale",
          id: crypto.randomUUID(),
          issue: delivery.issue,
          eventType: event.type,
          eventAt: event.at,
          lastAt: lastAt ?? 0,
          deliveryId: delivery.deliveryId,
          at: now,
        });
        return { duplicate: false, accepted: false };
      }
      if (order.lastAt !== null && order.lastAt !== lastAt) {
        this.sql.exec(
          `INSERT INTO issue_clock (issue, last_at) VALUES (?, ?)
           ON CONFLICT (issue) DO UPDATE SET last_at = excluded.last_at`,
          delivery.issue,
          order.lastAt,
        );
      }
      const before = this.load(delivery.issue) ?? initialState(delivery.issue);
      const step = decide(before, event);
      if (step.accepted) {
        this.apply(before, step, event.type, delivery.deliveryId, event.at, now);
      }
      this.runGate(now);
      return { duplicate: false, accepted: step.accepted };
    });
    await this.flushSafely();
    await this.scheduleAlarm(now, false);
    if (delivery.issue > 0 && !result.duplicate) {
      this.queueShadow([delivery.issue], delivery.event?.type ?? delivery.pull?.kind ?? "fact");
    }
    return result;
  }

  /**
   * plan のときに出来事を受ける（Issue #136）。出来事は「この Issue を見直せ」という合図としてだけ使い、中身で番を変えない。
   * 事実（PR・チェック・レビュー・ラベルの一覧・人）は今までどおり台帳と D1 に書く。生存の知らせは、回の行に書いてから見直す
   */
  private async receivePlan(delivery: Delivery): Promise<ReceiveResult> {
    const now = this.now();
    const result = this.ctx.storage.transactionSync((): ReceiveResult => {
      const seen = this.sql.exec(
        "SELECT 1 FROM deliveries WHERE delivery_id = ?",
        delivery.deliveryId,
      );
      if (seen.toArray().length > 0) return { duplicate: true, accepted: false };
      this.sql.exec(
        "INSERT INTO deliveries (delivery_id, received_at) VALUES (?, ?)",
        delivery.deliveryId,
        now,
      );
      if (delivery.pull) this.notePull(delivery.pull, delivery.receivedAt ?? now);
      const issue = delivery.issue > 0 ? delivery.issue : (delivery.pull?.issue ?? 0);
      const event = delivery.event;
      if (event !== null) {
        if (delivery.change) this.noteLabel(delivery, delivery.change, event.at);
        if (delivery.people) this.notePeople(delivery.issue, delivery.people, event.at);
      }
      if (issue <= 0) return { duplicate: false, accepted: false };
      // 見直しが読まないチェック（Pullfrog の実行そのもの・ほかの App のチェック）の終わりでは、見直さない（Issue #155）
      const pull = delivery.pull;
      if (pull?.kind === "check" && !readsCheck(pull, namingOf(this.env))) {
        return { duplicate: false, accepted: false };
      }
      if (event?.type === "heartbeat") this.planner.alive(issue, event.run, now);
      else this.planner.signal(issue, event?.type ?? delivery.pull?.kind ?? "fact", true, now);
      return { duplicate: false, accepted: true };
    });
    await this.flushSafely();
    await this.scheduleAlarm(now, false);
    return result;
  }

  /**
   * アラーム。期限が来た Issue を期限切れにし、関門を回し、記録を D1 に書く。
   * 例外はここで受け、必ず次のアラームを掛ける（失敗したときは RETRY_MS 後）。
   */
  async alarm(): Promise<void> {
    const now = this.now();
    let failed = false;
    if (this.planning()) {
      // plan: 時刻の来た見直しを流す（Issue #136）
      try {
        await this.planner.runDue();
        await this.flush();
      } catch (error) {
        failed = true;
        console.error("指揮のアラームの処理（plan）が失敗しました", error);
      } finally {
        await this.scheduleAlarm(this.now(), failed);
      }
      return;
    }
    try {
      this.ctx.storage.transactionSync(() => {
        this.expireDue(now);
        this.runGate(now);
        this.skipDueReminders(now);
      });
      await this.flush();
    } catch (error) {
      failed = true;
      console.error("指揮のアラームの処理が失敗しました", error);
    } finally {
      await this.scheduleAlarm(now, failed);
    }
  }

  /** 今の決め方（`GET /state` が返す。Issue #136） */
  async engineName(): Promise<Engine> {
    return this.planning() ? "plan" : "rules";
  }

  /**
   * plan の Issue ごとの見直しの答えの控え（状態の名前・人待ちの理由・待ちの仕事・動いている回・次に見直す時刻。Issue #136）。
   * 番号の小さい順。今の決まりのときは空
   */
  async planSnapshot(): Promise<PlanView[]> {
    return this.planning() ? this.planner.views() : [];
  }

  /**
   * 盤面（`GET /board`。Issue #172）に要る値: plan の見直しの答えの控えに持ち主を足したもの・この 1 時間の GitHub の読みの回数と上限・
   * 枠の上限。持ち主は、待ちは今の持ち主・ほかは回の持ち主（枠の数えと同じ選び方）。今の決まりのときは行が空
   */
  async boardSnapshot(): Promise<BoardSnapshot> {
    const now = this.now();
    const limits = limitsOf(this.env);
    const settings = {
      perOwner: limits.perOwner,
      refinePerOwner: refineLimitOf(this.env),
      total: limits.total,
    };
    if (!this.planning()) {
      return {
        engine: "rules",
        rows: [],
        reads: { calls: 0, limit: this.planner.settings().readsPerHour },
        limits: settings,
      };
    }
    return this.ctx.storage.transactionSync(() => ({
      engine: "plan" as const,
      rows: this.planner.views().map((v) => ({
        issue: v.issue,
        phase: v.phase,
        wait: v.wait,
        job: v.job,
        run: v.run,
        turn: v.turn,
        slot: v.slot,
        owner: v.turn === "waiting" ? this.currentOwner(v.issue) : this.runOwner(v.issue),
        nextAt: v.nextAt,
        reviewedAt: v.reviewedAt,
      })),
      reads: this.planner.readsInHour(now),
      limits: settings,
    }));
  }

  /**
   * 毎時の突き合わせ（plan のとき。Issue #136）。台帳に終わっていない回・解いていない人待ちがある Issue と、渡された Issue
   * （開いていて合図のラベルがある）を、急がない見直しに積む。積んだ数を返す（今の決まりのときは 0）
   */
  async planSweep(issues: readonly number[]): Promise<number> {
    const now = this.now();
    const n = this.ctx.storage.transactionSync(() =>
      this.engine() === "plan" ? this.planner.sweep(issues, now) : 0,
    );
    if (n > 0) await this.scheduleAlarm(now, false);
    return n;
  }

  /** Issue ごとの状態（`GET /state` が返す）。番号の小さい順 */
  async snapshot(): Promise<IssueState[]> {
    return this.sql.exec<IssueRow>("SELECT * FROM issues ORDER BY issue").toArray().map(toState);
  }

  /**
   * 起動を始めてよいかを決める（キューの受け手が `/fire` を呼ぶ前に聞く）。依頼は Issue・回・仕事の 3 つで一意。
   * もう起動した・あきらめた・その回をもう待っていない依頼は始めない。別の受け手が起動している間（FIRE_LEASE_MS）は後で受け直させる。
   */
  async beginFire(request: FireRequest): Promise<BeginFire> {
    const now = this.now();
    const begin = this.ctx.storage.transactionSync((): BeginFire => {
      const row = this.loadFire(request);
      if (row?.status === "fired" || row?.status === "failed")
        return { go: false, reason: row.status };
      // plan のときは、plan の台帳の回の行で決める（Issue #136）
      const plan = this.engine() === "plan";
      const state = plan ? null : this.load(request.issue);
      const awaiting = plan
        ? this.planner.awaitingFire(request)
        : state !== null && awaitingFire(state, request.run, request.job);
      if (!awaiting) {
        // その回をもう待っていない依頼は終わり。口ごとの失敗も、もう要らない（Issue #128）
        this.clearPortTries(request);
        return { go: false, reason: "stale" };
      }
      // 起動を待つ長さの上限を過ぎていれば、呼ばずにあきらめて人の番にする（アラームより先に依頼が届いたとき）
      if (row && fireWaitedTooLong(row.started_at ?? row.updated_at, now)) {
        this.giveUpFire(request, state, row.failures, now);
        return { go: false, reason: "failed" };
      }
      if (row && row.lease_until !== null && row.lease_until > now) {
        const retryAfterSeconds = Math.max(1, Math.ceil((row.lease_until - now) / 1000));
        return { go: false, reason: "busy", retryAfterSeconds };
      }
      // 起動の口は、回の持ち主の口の並びか既定の口の並び（Issue #125・#128）。どちらも無ければ、呼ばずにあきらめて人の番にする
      const candidates = candidatePorts(
        this.runOwner(request.issue),
        request.job,
        portBookOf(this.env),
      );
      if (candidates.length === 0) {
        this.holdFire(request, now, now);
        this.enqueue({
          kind: "fire-attempt",
          id: crypto.randomUUID(),
          ...request,
          result: "fatal",
          httpStatus: null,
          retryAfterSeconds: null,
          sessionId: null,
          at: now,
          port: null,
          detail: "no-routine",
        });
        this.giveUpFire(request, state, row?.failures ?? 0, now);
        return { go: false, reason: "failed" };
      }
      // 試す順に、使い切っていない・上限（429）で待っていない口を選ぶ。どれも待っていれば、いちばん早く空く時刻まで待たせる
      // （ほかの人の口の起動は進む）。どれも使い切っていれば（設定が変わって口が減ったときなど）、呼ばずにあきらめて人の番にする
      const pick = pickPort(candidates, this.spentPorts(request), this.limitedPorts(now));
      if (pick.kind === "none") {
        this.giveUpFire(request, state, row?.failures ?? 0, now);
        return { go: false, reason: "failed" };
      }
      if (pick.kind === "wait") {
        const limited = pick.until;
        this.holdFire(request, limited, now);
        const since = row?.started_at ?? row?.updated_at ?? now;
        if (state) {
          const step = postponeStart(
            state,
            request.run,
            request.job,
            limited,
            fireWaitLimit(since),
          );
          if (step.accepted) this.apply(state, step, "fire-delayed", null, now, now);
        }
        const retryAfterSeconds = Math.max(1, Math.ceil((limited - now) / 1000));
        return { go: false, reason: "busy", retryAfterSeconds };
      }
      const port = pick.port;
      this.holdFire(request, now + FIRE_LEASE_MS, now);
      // /fire を呼ぶ前に、結果の分からない試みとして残す（結果を渡す前に受け手が落ちても、起動を数えられる）
      const attemptId = crypto.randomUUID();
      this.enqueue({
        kind: "fire-attempt",
        id: attemptId,
        ...request,
        result: null,
        httpStatus: null,
        retryAfterSeconds: null,
        sessionId: null,
        at: now,
        port,
      });
      return { go: true, attemptId, port };
    });
    if (begin.go || begin.reason === "failed") {
      await this.flushSafely();
      await this.scheduleAlarm(now, false);
    }
    return begin;
  }

  /**
   * `/fire` を呼んだ結果を受ける。起動したら、セッションの ID を持つ。
   * 上限（429）なら、その口を待たせ、次の口が空いていればすぐ次の口でやり直す。どの口も待っていれば、いちばん早く空く時刻まで
   * 待ち、待つ間に期限切れで出し直さないよう期限を延ばす（失敗には数えない）。
   * 5xx・通信の失敗は口ごとに数え、同じ口で MAX_FIRE_FAILURES 回続くか、やり直しても無駄な応答なら、その口を使い切って次の口に移る
   * （Issue #128）。どの口も使い切ったら、起動をあきらめて人の番にする。
   * 429・5xx が続き、最初に試みてから待つ長さの上限（MAX_FIRE_WAIT_MS）に達したときも、起動をあきらめて人の番にする。
   */
  async fireResult(request: FireRequest, result: FireResult): Promise<FireOutcome> {
    const now = this.now();
    const outcome = this.ctx.storage.transactionSync((): FireOutcome => {
      this.enqueue({
        kind: "fire-attempt",
        id: result.attemptId ?? crypto.randomUUID(),
        ...request,
        result: result.kind === "error" && !result.retryable ? "fatal" : result.kind,
        httpStatus: result.httpStatus,
        retryAfterSeconds: result.kind === "rate-limited" ? result.delaySeconds : null,
        sessionId: result.kind === "fired" ? result.sessionId : null,
        at: result.calledAt,
        ...(result.port === undefined ? {} : { port: result.port }),
        ...(result.rateLimit === undefined
          ? {}
          : {
              rateLimitHeaders: result.rateLimit.headers,
              rateLimitRemaining: result.rateLimit.remaining,
              rateLimitResetAt: result.rateLimit.resetAt,
            }),
      });
      // 起動の上限（429）は、口ごとに覚える（同じ口のほかの依頼も、その間は呼ばずに待たせる。Issue #125）
      if (result.port !== undefined) {
        if (result.kind === "rate-limited") {
          this.limitPort(result.port, now + result.delaySeconds * 1000);
        } else if (result.kind === "fired") {
          // 過ぎた覚えだけを消す（同じ口を同時に呼んだ別の依頼が、先に 429 で付けた覚えを消さない）
          this.sql.exec(
            "DELETE FROM fire_ports WHERE port = ? AND limited_until <= ?",
            result.port,
            now,
          );
        }
      }
      const row = this.loadFire(request);
      if (!row || row.status !== "pending") return { gaveUp: false, delaySeconds: null };
      const plan = this.engine() === "plan";
      const state = plan ? null : this.load(request.issue);
      if (result.kind === "fired") {
        this.updateFire(
          request,
          "fired",
          row.failures,
          now,
          result.sessionId,
          result.sessionUrl,
          result.calledAt,
        );
        // 着手の期限は、起動できた時刻から数える（plan は回の行に起動した時刻を書く）
        if (plan) this.planner.fired(request, now);
        if (state) {
          const step = fireStarted(state, request.run, request.job, now);
          if (step.accepted) this.apply(state, step, "fire-started", null, now, now);
        }
        return { gaveUp: false, delaySeconds: null };
      }
      const failures = result.kind === "error" ? row.failures + 1 : row.failures;
      const since = row.started_at ?? row.updated_at;
      // 口を知らない結果（口の名前を添えない古い受け手）は、今までどおり依頼ごとに数える
      const port = result.port ?? null;
      const portFailures =
        result.kind === "error" && port !== null
          ? this.failPort(request, port, result.retryable)
          : failures;
      // 結果を受けた後に次に試す口（その口を使い切った・待たせたことを書いた後に選ぶ）
      const pick =
        port === null
          ? null
          : pickPort(
              candidatePorts(this.runOwner(request.issue), request.job, portBookOf(this.env)),
              this.spentPorts(request),
              this.limitedPorts(now),
            );
      const delay = fireRetryDelay(result, pick, port, portFailures, now);
      if (delay === null || fireWaitedTooLong(since, now)) {
        this.giveUpFire(request, state, failures, now);
        return { gaveUp: true, delaySeconds: null };
      }
      const delaySeconds = delay;
      // 遅らせる間は印を持ったままにする（待つ間に同じ依頼の 2 通めが届いても、/fire を呼ばずに後へ回す）
      this.sql.exec(
        `UPDATE fires SET lease_until = ?, failures = ?, updated_at = ?
         WHERE issue = ? AND run = ? AND job = ?`,
        now + delaySeconds * 1000,
        failures,
        now,
        request.issue,
        request.run,
        request.job,
      );
      if (state) {
        const notBefore = now + delaySeconds * 1000;
        const step = postponeStart(
          state,
          request.run,
          request.job,
          notBefore,
          fireWaitLimit(since),
        );
        if (step.accepted) this.apply(state, step, "fire-delayed", null, now, now);
      }
      return { gaveUp: false, delaySeconds };
    });
    await this.flushSafely();
    await this.scheduleAlarm(now, false);
    return outcome;
  }

  /**
   * 影のときに届いた起動の依頼を、呼ばずに捨てたことを残す（live の間に積まれ、影へ戻した後に届いた依頼）。
   * 依頼の状態は変えない（live に戻した後は、期限切れの出し直しが新しい回で頼み直す）。
   */
  async dropFire(request: FireRequest): Promise<void> {
    const now = this.now();
    this.ctx.storage.transactionSync(() => {
      this.enqueue({
        kind: "fire-attempt",
        id: crypto.randomUUID(),
        ...request,
        result: "dropped-shadow",
        httpStatus: null,
        retryAfterSeconds: null,
        sessionId: null,
        at: now,
      });
    });
    await this.flushSafely();
    await this.scheduleAlarm(now, false);
  }

  /**
   * ラベルの写しを書いてよいかを決める（写しの受け手が GitHub に書く前に聞く）。
   * 写しは「番のラベルをこれ 1 つにする」形（core/step.ts の statusAction）なので、いちばん新しい写しだけを書けばよい。
   * もっと新しい写しがある・もう書いた写しは捨てさせる。同じ Issue の別の写しを書いている間（LABEL_LEASE_MS）は、後で受け直させる。
   */
  async beginLabel(sync: LabelSync): Promise<BeginLabel> {
    const now = this.now();
    return this.ctx.storage.transactionSync((): BeginLabel => {
      const row = this.loadLabel(sync.issue);
      if (!row || sync.seq < row.seq || sync.seq <= row.written_seq) {
        return { go: false, reason: "stale" };
      }
      // いちばん新しい写しでも、今の番に合わなければ古い（書く前に人が番を動かした。例: 人の番の写しの後に、人が付け直して AI の番）
      // 指揮の知らない Issue（旧ラベルの写しだけが作る写し）は、まだ番を持たない人の番として確かめる
      // plan のときは、写しは今の姿との差分で、番に合うかは見直しで決めた（こだまも使わない。Issue #136）
      const plan = this.engine() === "plan";
      const state = this.load(sync.issue) ?? initialState(sync.issue);
      if (!plan && !labelsFit(state, sync.add)) {
        return { go: false, reason: "stale" };
      }
      if (row.lease_until !== null && row.lease_until > now && row.lease_seq !== sync.seq) {
        const retryAfterSeconds = Math.max(1, Math.ceil((row.lease_until - now) / 1000));
        return { go: false, reason: "busy", retryAfterSeconds };
      }
      this.sql.exec(
        "UPDATE labels SET lease_seq = ?, lease_until = ? WHERE issue = ?",
        sync.seq,
        now + LABEL_LEASE_MS,
        sync.issue,
      );
      if (!plan) this.expectEchoes(sync, now);
      return { go: true };
    });
  }

  /**
   * ラベルの写しを書き終えた（written: 書けた。書けなかったときは、書く手を空けるだけ）。
   * gaveUp: 受け手が、その写しを書くのをあきらめた（番号と時刻を残し、`GET /state` に出す。番は動かさない）。
   * removed: 受け手が本当に外したラベル。こだまを認める覚えを、本当に変えたものに絞る（narrowEchoes）
   */
  async endLabel(
    sync: LabelSync,
    written: boolean,
    gaveUp = false,
    removed: readonly string[] = [],
  ): Promise<void> {
    const now = this.now();
    let plan = false;
    this.ctx.storage.transactionSync(() => {
      plan = this.engine() === "plan";
      this.narrowEchoes(sync, written, removed, now);
      if (gaveUp && !written) {
        this.sql.exec(
          `UPDATE labels SET gave_up_seq = ?, gave_up_at = ?
           WHERE issue = ? AND (gave_up_seq IS NULL OR gave_up_seq < ?)`,
          sync.seq,
          now,
          sync.issue,
          sync.seq,
        );
      }
      this.sql.exec(
        `UPDATE labels SET lease_seq = NULL, lease_until = NULL
         WHERE issue = ? AND lease_seq = ?`,
        sync.issue,
        sync.seq,
      );
      if (written) {
        this.sql.exec(
          `UPDATE labels SET written_seq = ?, written_at = ?
           WHERE issue = ? AND written_seq < ?`,
          sync.seq,
          now,
          sync.issue,
          sync.seq,
        );
        // plan: 人待ちの理由のラベルを書き終えた・外し終えた時刻を台帳に書く（Issue #136）
        if (plan) this.planner.labelWritten(sync, now);
      }
    });
    if (plan) await this.scheduleAlarm(now, false);
  }

  /**
   * PR を Ready にする書き込みを、受け手があきらめた。Approve 待ちで、頼んだ commit が今の通った commit なら、人の番にして
   * needs:help を写す（core の decide。古い知らせなら何もしない）。同じ知らせを 2 回受けても、1 回しか番を変えない。
   */
  async readyFailed(request: ReadyRequest): Promise<void> {
    if (this.planning()) {
      const now = this.now();
      this.ctx.storage.transactionSync(() => this.planner.readyFailed(request, now));
      await this.flushSafely();
      await this.scheduleAlarm(now, false);
      return;
    }
    await this.receive({
      deliveryId: `ready-failed:${request.issue}:${request.pr}:${request.sha}`,
      issue: request.issue,
      event: { type: "ready-failed", sha: request.sha, at: this.now() },
    });
  }

  /**
   * セッションの ID から、そのセッションが今取っている回を引く（生存の知らせに Issue と回が無いとき、受け口が聞く）。
   * `/claim` で名乗った ID で、まだ終わりを受けておらず、その Issue が AI の番で、その回を取っているときだけ返す。
   */
  async sessionRun(sessionId: string): Promise<{ issue: number; run: number } | null> {
    if (this.planning()) return this.planner.sessionRun(sessionId);
    const rows = this.sql
      .exec<{ issue: number; run: number }>(
        `SELECT issue, run FROM claims WHERE session_id = ? AND outcome IS NULL
         ORDER BY claimed_at DESC LIMIT 1`,
        sessionId,
      )
      .toArray();
    const claim = rows[0];
    if (!claim) return null;
    const state = this.load(claim.issue);
    if (!state || state.turn !== "ai" || !state.claimed || state.run !== claim.run) return null;
    return claim;
  }

  /**
   * 覚えている書き手の書き込みの権限（Issue #118。受け口が、GitHub に聞く前に聞く）。
   * 聞いてから PERMISSION_CACHE_MS の間（core の permissionFresh）なら true・false、覚えていない・古ければ null。
   */
  async reviewerPermission(login: string): Promise<boolean | null> {
    const row = this.sql
      .exec<{ writer: number; asked_at: number }>(
        "SELECT writer, asked_at FROM reviewer_permissions WHERE login = ?",
        login.toLowerCase(),
      )
      .toArray()[0];
    if (!row || !permissionFresh(row.asked_at, this.now())) return null;
    return row.writer === 1;
  }

  /** GitHub に聞けた書き手の書き込みの権限を覚える（Issue #118。聞いた時刻は指揮の時計） */
  async rememberPermission(login: string, writer: boolean): Promise<void> {
    this.sql.exec(
      `INSERT INTO reviewer_permissions (login, writer, asked_at) VALUES (?, ?, ?)
       ON CONFLICT (login) DO UPDATE SET writer = excluded.writer, asked_at = excluded.asked_at`,
      login.toLowerCase(),
      writer ? 1 : 0,
      this.now(),
    );
  }

  /**
   * セッションが、回の持ち主として、まだ外へ送ってよいかを答える（`POST /owner`。読むだけで、番は動かさない）。
   * ID ごとに、`/claim` で名乗った回のうち、いちばん新しく取ったものと、その Issue の今の状態から決める（core の ownerOf）。
   */
  async owner(sessionIds: readonly string[]): Promise<OwnerAnswer> {
    if (this.planning()) return this.planner.owner(sessionIds);
    const answers = sessionIds.map((id) => {
      const claim =
        this.sql
          .exec<OwnerClaim>(
            `SELECT issue, run, job, outcome FROM claims WHERE session_id = ?
             ORDER BY claimed_at DESC, run DESC LIMIT 1`,
            id,
          )
          .toArray()[0] ?? null;
      return ownerOf(claim, claim ? this.load(claim.issue) : null);
    });
    return combineOwner(answers);
  }

  /**
   * 旧ラベルを新しいラベルに写す（毎時の突き合わせが頼む。core/reconcile.ts の relabels）。写しの番号を付けて、GitHub への写しとして送る。
   * いちばん新しい写しをまだ書き終えていない Issue には送らない（番のラベルの写しを、旧ラベルの写しで追い越して捨てさせないため。次の回に頼み直す）。
   * ただし終わりの番（done）の Issue には送る（終わった後の写しは番のラベルを外すものだけなので、追い越しても中身は変わらない。
   * 終わったときの写しを受け手があきらめた Issue も、毎時の突き合わせで片付ける。Issue #97）。
   * 閉じた Issue に残った番のラベルを外す頼み（core/reconcile.ts の doneRelabels）も、ここで送る（reason: done-labels）。
   * 番は動かさない。送った Issue の番号を返す。
   */
  async relabel(
    requests: readonly Relabel[],
    reason: "relabel" | "done-labels" = "relabel",
  ): Promise<number[]> {
    const now = this.now();
    // plan のときは、旧ラベル・閉じた Issue のラベルも見直しで片付ける（plan の差分が外す。Issue #136）
    if (this.planning()) return [];
    const sent = this.ctx.storage.transactionSync((): number[] => {
      const shadow = isShadow(this.env.DIRECTOR_MODE);
      return requests.flatMap((r) => {
        const row = this.loadLabel(r.issue);
        // 付けるラベルは、今の番に合うものだけにする（合わない写しは、書く前に捨てられ、旧ラベルも外れないため）。
        // 書く前に番が動いて捨てられても、指揮の次の写しが旧ラベルを外す（番のラベルの写しは、旧ラベルも外す）
        const state = this.load(r.issue) ?? initialState(r.issue);
        if (row && row.written_seq !== row.seq && state.turn !== "done") return [];
        const add = r.add.filter((l) => labelsFit(state, [l]));
        // 付けられなかった新しいラベルの旧ラベルは、外さずに残す（人が付けた合図を黙って消さない。次の回に写し直す）
        const dropped = r.add.filter((l) => !add.includes(l));
        const remove = r.remove.filter((old) => !dropped.includes(OLD_LABELS[old] as StatusLabel));
        if (add.length === 0 && remove.length === 0) return [];
        const action: Action = {
          type: "label",
          issue: r.issue,
          add,
          remove,
          seq: this.nextLabelSeq(r.issue, waitLabel(add)),
        };
        this.enqueue({
          kind: "action",
          id: crypto.randomUUID(),
          action,
          reason,
          deliveryId: null,
          at: now,
          shadow,
          processedAt: now,
        });
        return [r.issue];
      });
    });
    await this.flushSafely();
    return sent;
  }

  /** Issue ごとの写しの様子（毎時の突き合わせが読む）。番号の小さい順 */
  async labelStatus(): Promise<LabelStatus[]> {
    return this.sql
      .exec<{
        issue: number;
        seq: number;
        written_seq: number;
        written_at: number | null;
        ready: number;
        gave_up_seq: number | null;
        gave_up_at: number | null;
      }>(
        `SELECT issue, seq, written_seq, written_at, ready, gave_up_seq, gave_up_at
         FROM labels ORDER BY issue`,
      )
      .toArray()
      .map((r) => ({
        issue: r.issue,
        seq: r.seq,
        writtenSeq: r.written_seq,
        writtenAt: r.written_at,
        ready: r.ready === 1,
        // 後の写しを書けたら、前にあきらめた写しは今の姿に関わらない
        gaveUp:
          r.gave_up_seq !== null && r.gave_up_at !== null && r.gave_up_seq > r.written_seq
            ? { seq: r.gave_up_seq, at: r.gave_up_at }
            : null,
      }));
  }

  /**
   * 回を取る（`POST /claim`）。取れるのは、その回の先の 1 つだけ（core の claim と、回ごとに 1 行の記録で決める）。
   * 取れたら、その回だけに効く合言葉を返す。指揮には、比べるための形（SHA-256）だけを持つ。
   */
  async claim(input: ClaimInput): Promise<ClaimResult> {
    const token = newToken();
    const tokenHash = toHex(await sha256(token));
    const now = this.now();
    const result = this.ctx.storage.transactionSync((): ClaimResult => {
      const r = this.claimSync(input, token, tokenHash, now);
      this.enqueue({
        kind: "claim",
        id: crypto.randomUUID(),
        issue: input.issue,
        run: input.run,
        job: r.claimed ? r.job : null,
        claimed: r.claimed,
        sessionId: input.sessionId ?? null,
        at: now,
      });
      return r;
    });
    await this.flushSafely();
    await this.scheduleAlarm(now, false);
    return result;
  }

  /** 回を取れるかを決め、取れたら記録する（claim のトランザクションの中で呼ぶ） */
  private claimSync(input: ClaimInput, token: string, tokenHash: string, now: number): ClaimResult {
    if (this.loadClaim(input.issue, input.run)) return { claimed: false };
    const plan = this.engine() === "plan";
    const state = plan ? null : this.load(input.issue);
    let job: Job | null;
    if (plan) {
      // plan: いちばん新しい回で、まだ終わらず取られていなければ取れる（Issue #136）
      job = this.planner.claim(input.issue, input.run, now);
      if (job === null) return { claimed: false };
    } else {
      job = state ? jobOf(state) : null;
      if (!state || !job) return { claimed: false };
    }
    const step = state ? claimRun(state, input.run, now) : null;
    if (step && !step.accepted) return { claimed: false };
    this.sql.exec(
      `INSERT INTO claims (issue, run, job, token_hash, claimed_at, session_id) VALUES (?, ?, ?, ?, ?, ?)`,
      input.issue,
      input.run,
      job,
      tokenHash,
      now,
      input.sessionId ?? null,
    );
    if (state && step) this.apply(state, step, "claim", null, now, now);
    const pullRef =
      this.sql
        .exec<{ head_ref: string | null }>(
          "SELECT head_ref FROM pulls WHERE issue = ? AND open = 1 ORDER BY pr DESC LIMIT 1",
          input.issue,
        )
        .toArray()[0]?.head_ref ?? null;
    return { claimed: true, job, token, owner: this.runOwner(input.issue), pullRef };
  }

  /**
   * 終わりを受ける（`POST /done`）。合言葉が、その回に渡したものと合うかを、時間の差が出ない比べ方で確かめる。
   * 同じ終わり方を 2 回受けても答えは同じ（状態は 1 回しか変えない）。前に違う終わり方を受けていたら断る。回が古ければ断る。
   */
  async finish(input: DoneInput & { token: string }): Promise<FinishResult> {
    const given = await sha256(input.token);
    const now = this.now();
    const result = this.ctx.storage.transactionSync((): FinishResult => {
      const row = this.loadClaim(input.issue, input.run);
      if (!row || !crypto.subtle.timingSafeEqual(fromHex(row.token_hash), given)) {
        return { ok: false, reason: "unauthorized" };
      }
      const log = (r: "accepted" | "duplicate" | "stale" | "conflict" | "mismatch") =>
        this.enqueue({
          kind: "done",
          id: crypto.randomUUID(),
          issue: input.issue,
          run: input.run,
          outcome: input.outcome,
          result: r,
          ...(input.prereview ? { prereview: input.prereview } : {}),
          at: now,
        });
      if (row.outcome !== null) {
        const same = row.outcome === input.outcome;
        log(same ? "duplicate" : "conflict");
        return same ? { ok: true, outcome: row.outcome } : { ok: false, reason: "conflict" };
      }
      const plan = this.engine() === "plan";
      const state = plan ? null : this.load(input.issue);
      const stale = plan
        ? !this.planner.canFinish(input.issue, input.run)
        : !state || state.run !== input.run;
      if (stale) {
        log("stale");
        return { ok: false, reason: "stale" };
      }
      // 終わり方が、回を取ったときの仕事に合わなければ受けない（終わり方を残さないので、合う終わり方で呼び直せる）
      if (!outcomeFits(row.job, input.outcome)) {
        log("mismatch");
        return { ok: false, reason: "mismatch" };
      }
      log("accepted");
      if (plan) this.planner.finish(input.issue, input.run, input.outcome, now);
      else if (state) {
        const step = finishRun(state, input.run, input.outcome, now);
        if (step.accepted) this.apply(state, step, `done:${input.outcome}`, null, now, now);
      }
      this.sql.exec(
        "UPDATE claims SET outcome = ?, done_at = ? WHERE issue = ? AND run = ?",
        input.outcome,
        now,
        input.issue,
        input.run,
      );
      if (!plan) this.runGate(now);
      return { ok: true, outcome: input.outcome };
    });
    await this.flushSafely();
    await this.scheduleAlarm(now, false);
    return result;
  }

  /**
   * 今の姿を読んで決める形の影（Issue #133。docs/plan-shadow.md）。PLAN_SHADOW が "1" のときだけ、Issue ごとに本物の GitHub を
   * 読み（読むだけ）、plan（src/core/plan.ts）の答えを、今の決まりの番・状態と並べて D1 の plan_shadow に 1 行ずつ残す。
   * 台帳にも GitHub にも書かない。起動もしない。読めなかった Issue も、読めなかったこととして残す。上限に当たったら、残りを読まない。
   * 書いた行の数を返す（動かないときは 0）
   */
  async planShadow(issues: readonly number[], cause: string): Promise<number> {
    const env = this.env as unknown as ShadowEnv;
    // plan のときは、見直しそのものが同じ表に残す（影は動かさない。Issue #136）
    if (!planShadowOn(env) || this.planning()) return 0;
    const naming = namingOf(this.env);
    let written = 0;
    let calls = 0;
    // 今の仕組みと同じ読み取りのトークンの上限を分け合うので、1 時間に読む回数（出来事ごとの見直しも合わせて）に上限を置く
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS shadow_reads (hour INTEGER PRIMARY KEY, calls INTEGER NOT NULL)",
    );
    const hour = Math.floor(this.now() / 3_600_000);
    this.sql.exec("DELETE FROM shadow_reads WHERE hour < ?", hour);
    const spent = () =>
      this.sql
        .exec<{ calls: number }>("SELECT calls FROM shadow_reads WHERE hour = ?", hour)
        .toArray()[0]?.calls ?? 0;
    for (const issue of [...new Set(issues)].filter((n) => n > 0).slice(0, MAX_SHADOW_ISSUES)) {
      // 1 回の見回りで読む回数と、1 時間に読む回数の上限
      if (calls >= MAX_SHADOW_CALLS || spent() >= MAX_SHADOW_CALLS_PER_HOUR) break;
      let row: ShadowRow;
      try {
        const rows = this.directorRows(issue);
        const read = await readObserved(
          env,
          issue,
          naming,
          (input, init) => this.githubFetch(input, init),
          {
            logins: rows.runOwner === null ? [] : [rows.runOwner],
            knownRefs: this.knownRefs(issue),
          },
        );
        if (read.outcome === "skipped") break;
        calls += read.calls;
        this.sql.exec(
          `INSERT INTO shadow_reads (hour, calls) VALUES (?, ?)
           ON CONFLICT (hour) DO UPDATE SET calls = calls + excluded.calls`,
          hour,
          read.calls,
        );
        // 指揮の台帳は、GitHub を読んだ後に読む（読んでいる間に受けた出来事も入れる）
        row = this.shadowRow(issue, cause, read, this.directorRows(issue));
      } catch (error) {
        // 1 本の失敗で、ほかの Issue の行を落とさない
        row = {
          issue,
          cause,
          outcome: "failed",
          detail: String(error),
          calls: 0,
          p: null,
          rows: null,
        };
      }
      if (await this.writeShadowRow(row)) written++;
      if (row.outcome === "rate-limited") break;
    }
    return written;
  }

  /** 読んだ答えと今の台帳から、影の 1 行を決める */
  private shadowRow(issue: number, cause: string, read: ShadowRead, rows: DirectorRows): ShadowRow {
    const p: Plan | null =
      read.observed === null
        ? null
        : plan(ledgerOf(rows), read.observed, this.now(), { room: this.shadowRoom(issue) });
    return {
      issue,
      cause,
      outcome: read.outcome,
      detail: read.detail,
      calls: read.calls,
      p,
      rows,
      status: read.observed?.status ?? null,
    };
  }

  /** 影の 1 行を D1 に書く（書けなくても指揮は止めない） */
  private async writeShadowRow(row: ShadowRow): Promise<boolean> {
    const { p, rows } = row;
    const state = rows?.state ?? null;
    const rulePhase = rows === null ? null : phaseOfState(state, rows.human !== null);
    const want = p === null ? null : statusOf(p.phase);
    try {
      await this.env.DB.prepare(
        `INSERT INTO plan_shadow
           (repository, id, issue, at, cause, outcome, detail, api_calls, phase, wait, job, actions,
            next_at, turn, work, run, passed, rule_phase, agree, status_name, status_category,
            want_category, status_differs)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          this.repository,
          crypto.randomUUID(),
          row.issue,
          this.now(),
          row.cause,
          row.outcome,
          row.detail,
          row.calls,
          p?.phase ?? null,
          p?.wait ?? null,
          p?.job ?? null,
          p === null ? null : JSON.stringify(p.actions),
          p?.nextAt ?? null,
          state?.turn ?? null,
          state?.work ?? null,
          state?.run ?? null,
          state === null ? null : state.passed ? 1 : 0,
          rulePhase ?? "human-driven",
          p === null || rulePhase === null ? null : p.phase === rulePhase ? 1 : 0,
          row.status?.name ?? null,
          row.status?.category ?? null,
          want?.category ?? null,
          p === null ? null : p.actions.some((a) => a.type === "status") ? 1 : 0,
        )
        .run();
      return true;
    } catch (error) {
      console.error("影の見直しを D1 に書けませんでした", row.issue, error);
      return false;
    }
  }

  /** その Issue の、係が知っている PR のブランチ（作り直しの `-r<n>` など、形から作れないものを含む） */
  private knownRefs(issue: number): string[] {
    return this.sql
      .exec<{ head_ref: string | null }>("SELECT head_ref FROM pulls WHERE issue = ?", issue)
      .toArray()
      .flatMap((r) => (r.head_ref === null ? [] : [r.head_ref]));
  }

  /** 積んだ影の見直しが終わるのを待つ（テストが使う） */
  async shadowIdle(): Promise<void> {
    await this.shadowing;
  }

  /** 影の見直しを鎖に積む（出来事の答えを待たせない。失敗は記録だけ） */
  private queueShadow(issues: number[], cause: string): void {
    if (!planShadowOn(this.env as unknown as ShadowEnv)) return;
    const next = this.shadowing
      .then(() => this.planShadow(issues, cause))
      .then(
        () => undefined,
        (error: unknown) => console.error("影の見直しが失敗しました", issues, error),
      );
    this.shadowing = next;
    this.ctx.waitUntil(next);
  }

  /** 影が GitHub を読む口（テストで偽の GitHub に差し替える） */
  protected githubFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return fetch(input, init);
  }

  /** 影の台帳の写しの元（今の台帳の、1 つの Issue の分） */
  private directorRows(issue: number): DirectorRows {
    const state = this.load(issue);
    const fires = this.sql
      .exec<{
        run: number;
        job: Job;
        status: FireRow["status"];
        started_at: number | null;
        updated_at: number;
      }>(
        "SELECT run, job, status, started_at, updated_at FROM fires WHERE issue = ? ORDER BY run",
        issue,
      )
      .toArray()
      .map((r) => ({
        run: r.run,
        job: r.job,
        status: r.status,
        startedAt: r.started_at,
        updatedAt: r.updated_at,
      }));
    const claims = this.sql
      .exec<{
        run: number;
        job: Job;
        claimed_at: number;
        outcome: DoneOutcome | null;
        done_at: number | null;
      }>(
        "SELECT run, job, claimed_at, outcome, done_at FROM claims WHERE issue = ? ORDER BY run",
        issue,
      )
      .toArray()
      .map((r) => ({
        run: r.run,
        job: r.job,
        claimedAt: r.claimed_at,
        outcome: r.outcome,
        doneAt: r.done_at,
      }));
    const entry = this.sql
      .exec<{ reason: HumanReason | null; since: number }>(
        "SELECT reason, since FROM human_entries WHERE issue = ?",
        issue,
      )
      .toArray()[0];
    const label = this.loadLabel(issue);
    return {
      issue,
      state,
      fires,
      claims,
      human: entry && state?.turn === "human" ? { reason: entry.reason, since: entry.since } : null,
      labelWrittenAt: label !== null && label.written_seq === label.seq ? label.written_at : null,
      runOwner: this.runOwner(issue),
      heads: this.sql
        .exec<{ pr: number; sha: string; first_seen_at: number; run: number | null }>(
          "SELECT pr, sha, first_seen_at, run FROM pull_revisions WHERE issue = ?",
          issue,
        )
        .toArray()
        .map((r) => ({ pr: r.pr, sha: r.sha, firstSeenAt: r.first_seen_at, run: r.run })),
    };
  }

  /** 影の関門: その Issue の持ち主に、今の決まりの台帳で空きがあるか（影は台帳を変えないので、近いもの） */
  private shadowRoom(issue: number): boolean {
    const states = this.loadActive();
    const owners = new Map<number, string | null>(
      states.map((state) => [
        state.issue,
        state.turn === "waiting" ? this.currentOwner(state.issue) : this.runOwner(state.issue),
      ]),
    );
    return openSlots(states, this.currentOwner(issue), owners, limitsOf(this.env)) > 0;
  }

  /** 影でないときに、することを送る口（中身は dispatch.ts。テストで差し替える） */
  protected async dispatch(actions: Action[]): Promise<void> {
    await sendActions(this.env, actions);
  }

  /** D1 の記録の表のリポジトリの列に入れる値（Issue #135。src/repository.ts） */
  private get repository(): string {
    return repositoryOf(this.env);
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private lastAt(issue: number): number | null {
    const rows = this.sql
      .exec<{ last_at: number }>("SELECT last_at FROM issue_clock WHERE issue = ?", issue)
      .toArray();
    return rows.length > 0 ? rows[0].last_at : null;
  }

  private load(issue: number): IssueState | null {
    const rows = this.sql.exec<IssueRow>("SELECT * FROM issues WHERE issue = ?", issue).toArray();
    return rows.length > 0 ? toState(rows[0]) : null;
  }

  /** 終わりの番でない Issue の状態（関門・期限切れ・アラームの時刻は、これだけを見ればよい） */
  private loadActive(): IssueState[] {
    return this.sql
      .exec<IssueRow>("SELECT * FROM issues WHERE turn != 'done' ORDER BY issue")
      .toArray()
      .map(toState);
  }

  private save(state: IssueState): void {
    this.sql.exec(
      `INSERT INTO issues
         (issue, turn, deadline, expired, stalled, run, claimed, waiting_since, work, fixes,
          ci_sha, review_sha, passed, expired_human)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (issue) DO UPDATE SET
         turn = excluded.turn, deadline = excluded.deadline, expired = excluded.expired,
         stalled = excluded.stalled, run = excluded.run, claimed = excluded.claimed,
         waiting_since = excluded.waiting_since, work = excluded.work, fixes = excluded.fixes,
         ci_sha = excluded.ci_sha, review_sha = excluded.review_sha, passed = excluded.passed,
         expired_human = excluded.expired_human`,
      state.issue,
      state.turn,
      state.deadline,
      state.expired,
      state.stalled,
      state.run,
      state.claimed ? 1 : 0,
      state.waitingSince,
      state.work,
      state.fixes,
      state.ciSha,
      state.reviewSha,
      state.passed ? 1 : 0,
      state.expiredHuman ? 1 : 0,
    );
  }

  /**
   * これから書く写しの変更を覚える（こだまを中身で見分ける。core/echo.ts）。同じ写しを受け直したときは、認める間を延ばす。
   * 残す長さ（ECHO_KEEP_MS）を過ぎた覚えは消す
   */
  private expectEchoes(sync: LabelSync, now: number): void {
    this.sql.exec("DELETE FROM echo_expected WHERE until_at < ?", now - ECHO_KEEP_MS);
    const known = this.sql
      .exec<{ labels: string }>("SELECT labels FROM issue_labels WHERE issue = ?", sync.issue)
      .toArray()[0];
    const present = new Set<string>(known ? (JSON.parse(known.labels) as string[]) : []);
    for (const e of expectedChanges(sync, now, present)) {
      this.sql.exec(
        `INSERT INTO echo_expected (issue, seq, label, action, from_at, until_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (issue, seq, label, action) DO UPDATE SET until_at = excluded.until_at`,
        sync.issue,
        sync.seq,
        e.label,
        e.action,
        e.from,
        e.until,
      );
    }
  }

  /**
   * 写しを書き終えた（書けなくても）ので、こだまを認める覚えを絞る（core/echo.ts の echoUntil）。
   * - 本当に外したラベルの覚えに、印（confirmed）を付ける（受け直しの前の試みで外したものも、印が残る）。
   * - まだこだまの来ていない覚えの間を、書き終えた時刻の少し後までに縮める（その後に起きた出来事は、この写しのこだまではない）。
   * - 書けたら、外すと覚えたのに、どの試みでも外していないラベルの覚えを消す（付いていなかったので、こだまは来ない。
   *   残すと、間のうちに人が同じラベルを外した操作を、こだまと取り違える）
   */
  private narrowEchoes(
    sync: LabelSync,
    written: boolean,
    removed: readonly string[],
    now: number,
  ): void {
    for (const label of removed) {
      this.sql.exec(
        `UPDATE echo_expected SET confirmed = 1
         WHERE issue = ? AND seq = ? AND action = 'unlabeled' AND label = ?`,
        sync.issue,
        sync.seq,
        label,
      );
    }
    this.sql.exec(
      `UPDATE echo_expected SET until_at = MIN(until_at, ?)
       WHERE issue = ? AND seq = ? AND matched_delivery IS NULL`,
      echoUntil(now),
      sync.issue,
      sync.seq,
    );
    if (written) {
      this.sql.exec(
        `DELETE FROM echo_expected
         WHERE issue = ? AND seq = ? AND action = 'unlabeled' AND confirmed = 0
           AND matched_delivery IS NULL`,
        sync.issue,
        sync.seq,
      );
    }
  }

  /**
   * PR・チェック・レビューの事実を、台帳の pulls・pull_revisions に書き、D1 に書く記録を積む（Issue #79）。
   * PR の今の姿は、覚えた出来事より古い（updated_at が前の）ものでは書き直さない（順が入れ替わって届いても、閉じた PR を開き直さない）。
   * PR の版は、その commit を最初に見たときに、何番めの版か（seq）と、積んだ回（core の revisionRun）を決める。
   * Issue を事実から引けなければ、台帳の PR の Issue を使う（チェックが付いた PR が fork でないかは、受け口が見た）
   */
  private notePull(fact: PrFact, seenAt: number): void {
    const known = fact.pr === null ? undefined : this.loadPull(fact.pr);
    const issue = fact.issue ?? known?.issue ?? null;
    if (fact.kind === "pull") {
      if (!known || known.at === null || fact.updatedAt === null || fact.updatedAt >= known.at) {
        this.sql.exec(
          `INSERT INTO pulls (pr, issue, head_sha, open, at, head_ref) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (pr) DO UPDATE SET
             issue = COALESCE(excluded.issue, pulls.issue), head_sha = excluded.head_sha,
             open = excluded.open, at = COALESCE(excluded.at, pulls.at),
             head_ref = COALESCE(excluded.head_ref, pulls.head_ref)`,
          fact.pr,
          issue,
          fact.headSha,
          fact.open ? 1 : 0,
          fact.updatedAt,
          fact.headRef,
        );
      }
      this.enqueue({ kind: "pull", fact });
    } else {
      this.enqueue(fact.kind === "check" ? { kind: "check", fact } : { kind: "review", fact });
    }
    const key = revisionOf(fact);
    if (key === null) return;
    let revision = this.sql
      .exec<{ seq: number; issue: number | null; run: number | null; first_seen_at: number }>(
        "SELECT seq, issue, run, first_seen_at FROM pull_revisions WHERE pr = ? AND sha = ?",
        key.pr,
        key.sha,
      )
      .toArray()[0];
    const created = !revision;
    if (!revision) {
      const seq =
        this.sql
          .exec<{ n: number | null }>(
            "SELECT MAX(seq) AS n FROM pull_revisions WHERE pr = ?",
            key.pr,
          )
          .one().n ?? 0;
      revision = {
        seq: seq + 1,
        issue,
        run:
          issue === null
            ? null
            : revisionRun(this.load(issue), this.lastDone(issue), seenAt, this.claimedAt(issue)),
        first_seen_at: seenAt,
      };
      this.sql.exec(
        `INSERT INTO pull_revisions (pr, sha, seq, issue, run, first_seen_at) VALUES (?, ?, ?, ?, ?, ?)`,
        key.pr,
        key.sha,
        revision.seq,
        revision.issue,
        revision.run,
        revision.first_seen_at,
      );
    }
    const sized = fact.kind === "pull" && fact.additions !== null ? fact : null;
    // 前から知っている版で、足す中身（差分の大きさ）も無ければ、記録を積まない（送り待ちを、事実の記録で膨らませない）
    if (!created && sized === null) return;
    this.enqueue({
      kind: "revision",
      pr: key.pr,
      sha: key.sha,
      seq: revision.seq,
      issue: revision.issue ?? issue,
      run: revision.run,
      additions: sized?.additions ?? null,
      deletions: sized?.deletions ?? null,
      changedFiles: sized?.changedFiles ?? null,
      firstSeenAt: revision.first_seen_at,
    });
  }

  /** Issue の今の回を取った時刻（取られていなければ null。版を積んだ回を決めるのに使う。core の revisionRun） */
  private claimedAt(issue: number): number | null {
    const state = this.load(issue);
    if (!state) return null;
    const row = this.sql
      .exec<{ claimed_at: number }>(
        "SELECT claimed_at FROM claims WHERE issue = ? AND run = ?",
        issue,
        state.run,
      )
      .toArray()[0];
    return row?.claimed_at ?? null;
  }

  /** Issue のいちばん新しい、終わりを受けた回（版を積んだ回を決めるのに使う。core の revisionRun） */
  private lastDone(issue: number): RunDone | null {
    const row = this.sql
      .exec<{ run: number; outcome: string; done_at: number }>(
        `SELECT run, outcome, done_at FROM claims
         WHERE issue = ? AND outcome IS NOT NULL AND done_at IS NOT NULL
         ORDER BY run DESC LIMIT 1`,
        issue,
      )
      .toArray()[0];
    return row ? { run: row.run, outcome: row.outcome, at: row.done_at } : null;
  }

  private loadPull(
    pr: number,
  ): { issue: number | null; open: number; at: number | null } | undefined {
    return this.sql
      .exec<{ issue: number | null; open: number; at: number | null }>(
        "SELECT issue, open, at FROM pulls WHERE pr = ?",
        pr,
      )
      .toArray()[0];
  }

  /** 閉じた PR が、その Issue の今の（いちばん新しい開いた）PR か（core の isCurrentPull。台帳の pulls で決める） */
  private isCurrentPull(fact: PullFact): boolean {
    const issue = fact.issue ?? this.loadPull(fact.pr)?.issue ?? null;
    if (issue === null) return true;
    const open = this.sql
      .exec<{ pr: number }>(
        "SELECT pr FROM pulls WHERE issue = ? AND open = 1 AND pr != ?",
        issue,
        fact.pr,
      )
      .toArray()
      .map((row) => row.pr);
    return isCurrentPull(fact.pr, open);
  }

  /**
   * ラベルの出来事から、Issue に付いているラベルの一覧を覚え直す（GitHub で起きた時刻が、覚えた時刻より古ければ上書きしない）。
   * 一覧ごと書き直すので、番の出来事にならずに指揮に届かなかったラベルの出来事の分も、次に届いた出来事で直る
   */
  private noteLabel(delivery: Delivery, change: LabelChange, at: number): void {
    if (!change.labels) return;
    this.sql.exec(
      `INSERT INTO issue_labels (issue, labels, at) VALUES (?, ?, ?)
       ON CONFLICT (issue) DO UPDATE SET labels = excluded.labels, at = excluded.at
       WHERE excluded.at >= issue_labels.at`,
      delivery.issue,
      JSON.stringify(change.labels.map((l) => l.toLowerCase())),
      at,
    );
  }

  /** 出来事が、覚えた変更のこだまなら、その覚えを使い済みにして true を返す（core の findEcho。時刻は出来事の時刻） */
  private takeEcho(delivery: Delivery, change: LabelChange, at: number): boolean {
    const rows = this.sql
      .exec<EchoRow>(
        `SELECT id, label, action, from_at, until_at FROM echo_expected
         WHERE issue = ? AND matched_delivery IS NULL ORDER BY id`,
        delivery.issue,
      )
      .toArray();
    const expected = rows.map((r) => ({
      label: r.label,
      action: r.action,
      from: r.from_at,
      until: r.until_at,
    }));
    const index = findEcho(expected, change, at);
    if (index === null) return false;
    this.sql.exec(
      "UPDATE echo_expected SET matched_delivery = ? WHERE id = ?",
      delivery.deliveryId,
      rows[index].id,
    );
    return true;
  }

  /** まだこだまの来ていない覚えのうち、ラベルと向きの合うものの終わりを、cut.until より後にしない（core の cutByOpposite） */
  private cutEchoes(issue: number, cut: ReturnType<typeof cutByOpposite>): void {
    this.sql.exec(
      `UPDATE echo_expected SET until_at = MIN(until_at, ?)
       WHERE issue = ? AND matched_delivery IS NULL AND action = ? AND lower(label) = ?`,
      cut.until,
      issue,
      cut.action,
      cut.label,
    );
  }

  private loadLabel(issue: number): LabelRow | null {
    const rows = this.sql
      .exec<LabelRow>(
        "SELECT seq, written_seq, written_at, lease_seq, lease_until FROM labels WHERE issue = ?",
        issue,
      )
      .toArray();
    return rows[0] ?? null;
  }

  /**
   * ラベルの写しに、Issue ごとの番号を付ける（いちばん新しい写しが、いちばん大きい番号）。
   * ready: その写しが待ちのラベル（status:ready か refine）を付けるものか（突き合わせが、書き終える前の待ちのラベルを人が外したと見誤らないため）
   */
  private nextLabelSeq(issue: number, ready: boolean): number {
    return this.sql
      .exec<{ seq: number }>(
        `INSERT INTO labels (issue, seq, ready) VALUES (?, 1, ?)
         ON CONFLICT (issue) DO UPDATE SET seq = seq + 1, ready = excluded.ready
         RETURNING seq`,
        issue,
        ready ? 1 : 0,
      )
      .one().seq;
  }

  /**
   * 起動の依頼を、まだ終わっていない形（pending）で持ち、until まで別の受け手に起動させない（同じ依頼で `/fire` を 2 回呼ばない）。
   * 最初に起動を試みた時刻（started_at）は、前からあればそのまま
   */
  private holdFire(r: FireRequest, until: number, now: number): void {
    this.sql.exec(
      `INSERT INTO fires (issue, run, job, status, lease_until, failures, updated_at, started_at)
       VALUES (?, ?, ?, 'pending', ?, 0, ?, ?)
       ON CONFLICT (issue, run, job) DO UPDATE SET
         lease_until = excluded.lease_until, updated_at = excluded.updated_at,
         started_at = COALESCE(fires.started_at, excluded.started_at)`,
      r.issue,
      r.run,
      r.job,
      until,
      now,
      now,
    );
  }

  /** 起動の上限で待っている口と、待つ終わりの時刻（過ぎた覚えは消す） */
  private limitedPorts(now: number): Map<string, number> {
    this.sql.exec("DELETE FROM fire_ports WHERE limited_until <= ?", now);
    const rows = this.sql
      .exec<{ port: string; limited_until: number }>("SELECT port, limited_until FROM fire_ports")
      .toArray();
    return new Map(rows.map((r) => [r.port, r.limited_until]));
  }

  /** 依頼の口ごとの失敗を消す（起動した・あきらめた・その回をもう待っていないとき。Issue #128） */
  private clearPortTries(r: FireRequest): void {
    this.sql.exec(
      "DELETE FROM fire_port_tries WHERE issue = ? AND run = ? AND job = ?",
      r.issue,
      r.run,
      r.job,
    );
  }

  /** この依頼で使い切った口（Issue #128） */
  private spentPorts(r: FireRequest): Set<string> {
    const rows = this.sql
      .exec<{ port: string }>(
        "SELECT port FROM fire_port_tries WHERE issue = ? AND run = ? AND job = ? AND spent = 1",
        r.issue,
        r.run,
        r.job,
      )
      .toArray();
    return new Set(rows.map((row) => row.port));
  }

  /**
   * 口が失敗を返した（5xx・通信の失敗・やり直しても無駄な答え）。その口で続いた失敗を数え、使い切ったら覚える。
   * 返すのは、その口で続いた失敗の数
   */
  private failPort(r: FireRequest, port: string, retryable: boolean): number {
    const prev =
      this.sql
        .exec<{ failures: number }>(
          "SELECT failures FROM fire_port_tries WHERE issue = ? AND run = ? AND job = ? AND port = ?",
          r.issue,
          r.run,
          r.job,
          port,
        )
        .toArray()[0]?.failures ?? 0;
    const failures = prev + 1;
    this.sql.exec(
      `INSERT INTO fire_port_tries (issue, run, job, port, failures, spent) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (issue, run, job, port) DO UPDATE SET failures = excluded.failures, spent = excluded.spent`,
      r.issue,
      r.run,
      r.job,
      port,
      failures,
      portSpent(retryable, failures) ? 1 : 0,
    );
    return failures;
  }

  /** 口が起動の上限（429）を返した。until まで、その口の起動を待たせる（前の覚えより短くしない） */
  private limitPort(port: string, until: number): void {
    this.sql.exec(
      `INSERT INTO fire_ports (port, limited_until) VALUES (?, ?)
       ON CONFLICT (port) DO UPDATE SET limited_until = MAX(fire_ports.limited_until, excluded.limited_until)`,
      port,
      until,
    );
  }

  /** 回の持ち主の材料（無ければ null） */
  private loadOwner(issue: number): (OwnerRecord & { runOwner: string | null }) | null {
    const row = this.sql
      .exec<{
        marked_by: string | null;
        marked_at: number | null;
        assignee: string | null;
        author: string | null;
        seen_at: number | null;
        run_owner: string | null;
      }>("SELECT * FROM issue_owners WHERE issue = ?", issue)
      .toArray()[0];
    if (!row) return null;
    return {
      markedBy: row.marked_by,
      markedAt: row.marked_at,
      assignee: row.assignee,
      author: row.author,
      seenAt: row.seen_at,
      runOwner: row.run_owner,
    };
  }

  /** Issue の出来事の人を、回の持ち主の材料に足す（core/person.ts の noteOwner） */
  private notePeople(issue: number, people: People, at: number): void {
    const known = this.loadOwner(issue);
    const next = noteOwner(known ?? EMPTY_OWNER, people, at);
    this.sql.exec(
      `INSERT INTO issue_owners (issue, marked_by, marked_at, assignee, author, seen_at, run_owner)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (issue) DO UPDATE SET
         marked_by = excluded.marked_by, marked_at = excluded.marked_at, assignee = excluded.assignee,
         author = excluded.author, seen_at = excluded.seen_at`,
      issue,
      next.markedBy,
      next.markedAt,
      next.assignee,
      next.author,
      next.seenAt,
      known?.runOwner ?? null,
    );
  }

  /** 今の持ち主（札を付けた人 → 担当者 → 作った人。分からなければ null） */
  private currentOwner(issue: number): string | null {
    return runOwnerOf(this.loadOwner(issue))?.login ?? null;
  }

  /** 今の回の持ち主（回を起動したときの持ち主。まだ起動していなければ今の持ち主） */
  private runOwner(issue: number): string | null {
    const record = this.loadOwner(issue);
    return record?.runOwner ?? runOwnerOf(record)?.login ?? null;
  }

  /** 起動を頼むときに、今の持ち主をその回の持ち主として覚え、返す */
  private fixRunOwner(issue: number): string | null {
    const owner = this.currentOwner(issue);
    this.sql.exec(
      `INSERT INTO issue_owners (issue, run_owner) VALUES (?, ?)
       ON CONFLICT (issue) DO UPDATE SET run_owner = excluded.run_owner`,
      issue,
      owner,
    );
    return owner;
  }

  private loadFire(r: FireRequest): FireRow | null {
    const rows = this.sql
      .exec<FireRow>(
        `SELECT status, lease_until, failures, started_at, updated_at FROM fires
         WHERE issue = ? AND run = ? AND job = ?`,
        r.issue,
        r.run,
        r.job,
      )
      .toArray();
    return rows[0] ?? null;
  }

  /** 起動をあきらめる（依頼を failed にし、その回をまだ待っていれば人の番にして、関門を回す） */
  private giveUpFire(
    request: FireRequest,
    state: IssueState | null,
    failures: number,
    now: number,
  ): void {
    if (this.engine() === "plan") {
      // plan: 起動を待っている回を「起動の失敗」で終え、見直す（人待ちは plan が決める。Issue #136）
      const ended = this.planner.fireGaveUp(request, now);
      this.updateFire(request, "failed", failures, now, null, null, undefined, ended);
      return;
    }
    const step = state ? fireFailed(state, request.run, request.job) : null;
    // 番が先へ進んでいた回（終わりは前の移りで書いた）には、起動の失敗の数を書かない（queries/rebuild-runs.sql と同じ）
    this.updateFire(
      request,
      "failed",
      failures,
      now,
      null,
      null,
      undefined,
      step?.accepted ?? false,
    );
    if (!state || !step) return;
    if (step.accepted) this.apply(state, step, "fire-failed", null, now, now);
    this.runGate(now);
  }

  /** 起動の依頼を終わりの形（起動した・あきらめた）にし、D1 に書く記録を積む */
  private updateFire(
    r: FireRequest,
    status: "fired" | "failed",
    failures: number,
    now: number,
    sessionId: string | null,
    sessionUrl: string | null,
    firedAt?: number,
    countFailures = true,
  ): void {
    // 終わった依頼の口ごとの失敗は、もう要らない（Issue #128）
    this.clearPortTries(r);
    this.sql.exec(
      `UPDATE fires SET status = ?, lease_until = NULL, failures = ?, session_id = ?, session_url = ?,
         updated_at = ? WHERE issue = ? AND run = ? AND job = ?`,
      status,
      failures,
      sessionId,
      sessionUrl,
      now,
      r.issue,
      r.run,
      r.job,
    );
    this.enqueue({
      kind: "fire",
      ...r,
      status,
      sessionId,
      failures,
      at: now,
      ...(firedAt === undefined ? {} : { firedAt }),
      ...(countFailures ? {} : { countFailures }),
    });
  }

  private loadClaim(issue: number, run: number): ClaimRow | null {
    const rows = this.sql
      .exec<ClaimRow>(
        "SELECT token_hash, job, outcome FROM claims WHERE issue = ? AND run = ?",
        issue,
        run,
      )
      .toArray();
    return rows[0] ?? null;
  }

  private enqueue(record: OutboxRecord): void {
    this.sql.exec("INSERT INTO outbox (record) VALUES (?)", JSON.stringify(record));
  }

  /** 判定の答えを保存し、番か回の番号か次の仕事が変わったら移りを、することがあればそれを、記録に積む */
  private apply(
    before: IssueState,
    step: Step,
    reason: string,
    deliveryId: string | null,
    at: number,
    processedAt: number,
  ): void {
    const after = step.state;
    this.save(after);
    if (before.turn !== "human" && after.turn === "human")
      this.enterHuman(after.issue, reason, processedAt);
    if (before.turn === "human" && after.turn !== "human") {
      this.sql.exec("DELETE FROM human_entries WHERE issue = ?", after.issue);
    }
    if (!awaitingApproval(before) && awaitingApproval(after)) {
      this.enterApproval(before, step, reason, at, processedAt);
    }
    if (awaitingApproval(before) && !awaitingApproval(after)) {
      this.leaveApproval(after, reason, at);
    }
    if (before.turn !== after.turn || before.run !== after.run || before.work !== after.work) {
      const ended = runEnd(before, after, reason);
      this.enqueue({
        kind: "transition",
        id: crypto.randomUUID(),
        issue: after.issue,
        from: before.turn,
        to: after.turn,
        reason,
        run: after.run,
        deliveryId,
        at,
        processedAt,
        work: after.work,
        ...(ended ? { ended } : {}),
      });
    }
    // 影かどうかは、判定した時に決める（影の間に溜まった記録を、live に替えた後に送らない）
    const shadow = isShadow(this.env.DIRECTOR_MODE);
    for (const decided of step.actions) {
      const action =
        decided.type === "label"
          ? {
              ...decided,
              seq: this.nextLabelSeq(decided.issue, waitLabel(decided.add)),
            }
          : decided;
      // 起動を頼むときに、その回の持ち主を決める（Issue #125。枠を人ごとに数え、持ち主の口で起動する）
      const owner = decided.type === "fire" ? this.fixRunOwner(decided.issue) : undefined;
      this.enqueue({
        kind: "action",
        id: crypto.randomUUID(),
        action,
        reason,
        deliveryId,
        at,
        shadow,
        processedAt,
        ...(owner === undefined ? {} : { owner }),
      });
    }
  }

  /**
   * 人の番に入った（Issue #71）。入りを human_entries に書き直す（同じトランザクションの中。先に台帳、あとで外へ）。
   * 知らせる理由（core/slack.ts の humanReason）なら、DM の知らせを送り待ちにする。影のときは送らず、送るはずだった中身を
   * D1 に残す記録を積む（送り待ちにしない）。
   */
  private enterHuman(issue: number, reason: string, now: number): void {
    this.enterHumanWith(issue, humanReason(reason), now);
  }

  /** 人の番（plan では人待ち）の入りを書き直す。why: 知らせる理由（null は知らせない） */
  private enterHumanWith(issue: number, why: HumanReason | null, now: number): void {
    const id = crypto.randomUUID();
    const shadow = isShadow(this.env.DIRECTOR_MODE);
    // その Issue の PR（いちばん新しいもの。閉じた PR も。PR が閉じて人の番になったときに、その PR を示す）
    const pr =
      this.sql
        .exec<{ pr: number }>(
          "SELECT pr FROM pulls WHERE issue = ? ORDER BY pr DESC LIMIT 1",
          issue,
        )
        .toArray()[0]?.pr ?? null;
    this.sql.exec(
      `INSERT INTO human_entries (issue, id, reason, since, pr, queued) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (issue) DO UPDATE SET
         id = excluded.id, reason = excluded.reason, since = excluded.since, pr = excluded.pr,
         queued = excluded.queued`,
      issue,
      id,
      why,
      now,
      pr,
      why === null || shadow ? 1 : 0,
    );
    if (why !== null && shadow) this.enqueue({ kind: "notice", id, issue, reason: why, at: now });
  }

  /**
   * Approve 待ちに入った（Issue #122）。入りを approval_entries に書き直し、D1 の approval_waits に 1 行を作る記録を積む。
   * PR と commit は、この判定で頼んだ Ready から読む（無ければ台帳のいちばん新しい開いた PR と、通った commit）。
   */
  private enterApproval(
    before: IssueState,
    step: Step,
    reason: string,
    at: number,
    now: number,
  ): void {
    const issue = step.state.issue;
    const ready = step.actions.find((a) => a.type === "ready");
    const pr =
      ready?.pr ??
      this.sql
        .exec<{ pr: number }>(
          "SELECT pr FROM pulls WHERE issue = ? AND open = 1 ORDER BY pr DESC LIMIT 1",
          issue,
        )
        .toArray()[0]?.pr ??
      null;
    const sha = ready?.sha ?? step.state.ciSha;
    const id = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO approval_entries (issue, id, since, pr, sha, remind_at, queued)
       VALUES (?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT (issue) DO UPDATE SET
         id = excluded.id, since = excluded.since, pr = excluded.pr, sha = excluded.sha,
         remind_at = excluded.remind_at, queued = 0`,
      issue,
      id,
      now,
      pr,
      sha,
      now + APPROVAL_REMIND_MS,
    );
    this.enqueue({ kind: "approval-enter", id, issue, pr, sha, from: before.turn, reason, at });
  }

  /** Approve 待ちを出た（Issue #122）。入りを消し、D1 の approval_waits の行に出た時刻を書く記録を積む */
  private leaveApproval(after: IssueState, reason: string, at: number): void {
    const entry = this.sql
      .exec<{ id: string }>("SELECT id FROM approval_entries WHERE issue = ?", after.issue)
      .toArray()[0];
    this.sql.exec("DELETE FROM approval_entries WHERE issue = ?", after.issue);
    // 入りの無い Approve 待ち（この台帳の形より前に入った行）は、D1 に入りの行が無いので書かない
    if (entry) this.enqueue({ kind: "approval-leave", id: entry.id, to: after.turn, reason, at });
  }

  /** Approve 待ちの Issue（毎時のまとめが読む）。入った古い順 */
  async approvalEntries(): Promise<ApprovalEntry[]> {
    if (this.planning()) return this.planner.approvals();
    return this.sql
      .exec<ApprovalEntry>(
        `SELECT a.issue, a.pr, a.since FROM approval_entries a JOIN issues i ON i.issue = a.issue
         WHERE i.turn = 'outside' AND i.passed = 1 ORDER BY a.since, a.issue`,
      )
      .toArray()
      .map((r) => ({ issue: r.issue, pr: r.pr, since: r.since }));
  }

  /**
   * Approve 待ちのうち、DM を送る時刻（remind_at）が来て、まだ知らせを渡していないもの（影のとき）を、送らないと決める
   * （送るはずだった中身を D1 に残す記録を積む）。live のときは sendPendingNotices が渡す
   */
  private skipDueReminders(now: number): void {
    if (!isShadow(this.env.DIRECTOR_MODE)) return;
    const rows = this.sql
      .exec<{ issue: number; id: string }>(
        "SELECT issue, id FROM approval_entries WHERE queued = 0 AND remind_at <= ?",
        now,
      )
      .toArray();
    for (const r of rows) {
      this.enqueue({ kind: "notice", id: r.id, issue: r.issue, reason: "approval", at: now });
      this.sql.exec(
        "UPDATE approval_entries SET queued = 1 WHERE issue = ? AND id = ?",
        r.issue,
        r.id,
      );
    }
  }

  /**
   * 待ちの列と枠の数字（毎時のまとめが読む。Issue #193）。作業中・待ち・持ち主・上限は、着手の関門（runGate）と同じ数え方
   * （作業中の Issue は回の持ち主・待ちの Issue は今の持ち主。WIP_LIMIT_PER_OWNER・WIP_LIMIT_TOTAL）。plan のときは plan_issues から
   * 数える（plan の関門と同じく、リファインメントの枠を分ける）
   */
  async queueStats(): Promise<QueueStats> {
    if (this.planning()) return this.planner.queueStats();
    const states = this.loadActive();
    const owners = new Map<number, string | null>(
      states.map((state) => [
        state.issue,
        state.turn === "waiting" ? this.currentOwner(state.issue) : this.runOwner(state.issue),
      ]),
    );
    return queueStats(states, owners, limitsOf(this.env));
  }

  /**
   * 人の番の Issue のうち、知らせる理由のもの（毎時のまとめが読む）。人の番に入った古い順。
   * 影のときも返す（まとめの受け手が、影なら送らずに記録だけ残す）
   */
  async humanEntries(): Promise<HumanEntry[]> {
    // plan のときは、今の人待ちがある Issue の入り（Issue #136）
    const join = this.planning()
      ? `SELECT h.issue, h.reason, h.since FROM human_entries h JOIN plan_issues i ON i.issue = h.issue
         WHERE h.reason IS NOT NULL AND i.phase = 'human-wait' ORDER BY h.since, h.issue`
      : `SELECT h.issue, h.reason, h.since FROM human_entries h JOIN issues i ON i.issue = h.issue
         WHERE h.reason IS NOT NULL AND i.turn = 'human' ORDER BY h.since, h.issue`;
    return this.sql
      .exec<{ issue: number; reason: HumanReason; since: number }>(join)
      .toArray()
      .map((r) => ({ issue: r.issue, reason: r.reason, since: r.since }));
  }

  /**
   * その入り（id）が、まだ人の番の今の入りか、Approve 待ちの今の入りか（Issue #71・#122。DM の受け手が送る前に聞く）。
   * 人の番・Approve 待ちから出た・入り直した後の古い知らせは送らない
   */
  async isHumanEntry(issue: number, id: string): Promise<boolean> {
    if (this.planning()) {
      // plan: 今の人待ちの入りか（Approve 待ちの 24 時間の知らせは、plan では出さない）
      const found = this.sql
        .exec("SELECT 1 FROM human_entries WHERE issue = ? AND id = ?", issue, id)
        .toArray();
      return found.length > 0 && this.planner.waitingNow(issue);
    }
    const human = this.sql
      .exec(
        `SELECT 1 FROM human_entries h JOIN issues i ON i.issue = h.issue
         WHERE h.issue = ? AND h.id = ? AND i.turn = 'human'`,
        issue,
        id,
      )
      .toArray();
    if (human.length > 0) return true;
    return (
      this.sql
        .exec(
          `SELECT 1 FROM approval_entries a JOIN issues i ON i.issue = a.issue
           WHERE a.issue = ? AND a.id = ? AND i.turn = 'outside' AND i.passed = 1`,
          issue,
          id,
        )
        .toArray().length > 0
    );
  }

  /** 影でないときに、DM の知らせを送る口（中身は slack.ts の sendNotices。テストで差し替える） */
  protected async notify(notices: DmNotice[]): Promise<void> {
    await sendNotices(this.env, notices);
  }

  /**
   * まだキューに渡していない DM の知らせを渡す（Issue #71）。渡せなくても例外を投げない（番の移り・起動・ラベルの写しを
   * 止めない。送り待ちのまま残り、次の書き込みかアラームで渡し直す。受け手が知らせの ID で重複を捨てる）
   */
  private async sendPendingNotices(): Promise<void> {
    const human = this.sql
      .exec<{ issue: number; id: string; reason: HumanReason; pr: number | null }>(
        "SELECT issue, id, reason, pr FROM human_entries WHERE queued = 0 ORDER BY since LIMIT ?",
        DISPATCH_CHUNK,
      )
      .toArray();
    // Approve 待ちが APPROVAL_REMIND_MS 動かない Issue の DM（Issue #122。入りごとに 1 回）
    const approval = this.sql
      .exec<{ issue: number; id: string; pr: number | null }>(
        `SELECT issue, id, pr FROM approval_entries WHERE queued = 0 AND remind_at <= ?
         ORDER BY remind_at LIMIT ?`,
        this.now(),
        DISPATCH_CHUNK,
      )
      .toArray();
    if (human.length + approval.length === 0) return;
    if (isShadow(this.env.DIRECTOR_MODE)) return;
    const rows = [...human, ...approval.map((r) => ({ ...r, reason: "approval" as const }))];
    try {
      await this.notify(
        rows.map((r) => ({ kind: "dm", id: r.id, issue: r.issue, reason: r.reason, pr: r.pr })),
      );
    } catch (error) {
      console.error("人の番の知らせをキューに渡せませんでした", error);
      return;
    }
    for (const r of rows) {
      // 渡している間に入り直した（id が替わった）行は、新しい入りなので印を付けない
      const table = r.reason === "approval" ? "approval_entries" : "human_entries";
      this.sql.exec(`UPDATE ${table} SET queued = 1 WHERE issue = ? AND id = ?`, r.issue, r.id);
    }
  }

  /** まだキューに渡していない、送る時の来た知らせの数（人の番の入り・時刻の来た Approve 待ち） */
  private unsentNoticeCount(now: number): number {
    const human = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM human_entries WHERE queued = 0")
      .one().n;
    const approval = this.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM approval_entries WHERE queued = 0 AND remind_at <= ?",
        now,
      )
      .one().n;
    return human + approval;
  }

  /**
   * まだ渡していない Approve 待ちの DM のうち、いちばん近い時刻（無ければ null）。live のときは、時刻の来たものを除く
   * （渡せなかったものは unsentNoticeCount で RETRY_MS 後に渡し直す。過ぎた時刻でアラームを詰めて回さない）。
   * 影のときは、時刻の来たものも含める（アラームが送らないと決めて印を付けるので、詰めて回らない）
   */
  private nextReminder(now: number): number | null {
    const after = isShadow(this.env.DIRECTOR_MODE) ? Number.MIN_SAFE_INTEGER : now;
    return this.sql
      .exec<{ at: number | null }>(
        "SELECT MIN(remind_at) AS at FROM approval_entries WHERE queued = 0 AND remind_at > ?",
        after,
      )
      .one().at;
  }

  /**
   * 関門。持ち主ごとの空きの数だけ、待ちの番の Issue を AI の番にする（Issue #125）。作業中の Issue は、その回の持ち主、
   * 待ちの Issue は、今の持ち主で数える
   */
  private runGate(now: number): void {
    const states = this.loadActive();
    const owners = new Map<number, string | null>(
      states.map((state) => [
        state.issue,
        state.turn === "waiting" ? this.currentOwner(state.issue) : this.runOwner(state.issue),
      ]),
    );
    const admitted = admit(states, now, owners, limitsOf(this.env));
    admitted.states.forEach((after, i) => {
      const before = states[i];
      if (sameState(before, after)) return;
      const actions = admitted.actions.filter((action) => action.issue === after.issue);
      this.apply(before, { state: after, actions, accepted: true }, "gate", null, now, now);
    });
  }

  /**
   * 期限が来た Issue を期限切れにする。ただし、その回の起動を待っている（/fire を 429・5xx で遅らせている）なら、
   * 起動が遅れただけなので期限切れに数えず、期限を延ばす（待つ長さの上限を超えたら、起動をあきらめて人の番にする）。
   */
  private expireDue(now: number): void {
    for (const state of this.loadActive()) {
      if (state.deadline === null || state.deadline > now) continue;
      if (this.holdIfFiring(state, now)) continue;
      const step = expire(state, now);
      if (step.accepted) this.apply(state, step, "expire", null, now, now);
    }
  }

  /** その回の起動を待っていれば、期限を延ばすか人の番にして true を返す（core の holdForFire） */
  private holdIfFiring(state: IssueState, now: number): boolean {
    const job = jobOf(state);
    if (!job) return false;
    const request: FireRequest = { issue: state.issue, run: state.run, job };
    const fire = this.loadFire(request);
    if (fire?.status !== "pending") return false;
    const wait = { notBefore: fire.lease_until, since: fire.started_at ?? fire.updated_at };
    const step = holdForFire(state, job, wait, now);
    if (!step.accepted) return false;
    const gaveUp = step.state.turn !== state.turn;
    this.apply(state, step, gaveUp ? "fire-timeout" : "fire-wait", null, now, now);
    if (gaveUp) this.updateFire(request, "failed", fire.failures, now, null, null);
    return true;
  }

  private pendingCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox").one().n;
  }

  /**
   * 積んだ記録を送り、D1 に書く。2 段に分ける（Issue #79）。
   * 1. まだ決めていない記録（dispatched が NULL）を 50 行ずつ全部読み、判定した時も今も影でない「すること」を送る口に渡し、
   *    送ったものに dispatched = 1、ほかに 0 を付ける。D1 より先に、送り待ちの量に依らず送る
   *    （D1 に書けない間に記録が溜まっても、起動・ラベルの写し・Ready が待たされない）。
   * 2. 決めた記録を 50 件ずつ D1 に書き、書けた分だけ消す（影の印は dispatched が 1 でないもの）。
   * 送った「すること」は、D1 に書けなくても送り直さない（送る口に渡せたので）。送る口に渡せなければ例外を投げ、次に送り直す
   * （受け手が Issue・回・仕事で重複を捨てる。ラベルの写しは何度しても同じ）。
   */
  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      await this.sendPendingNotices();
      for (;;) {
        await this.dispatchPending();
        const rows = this.sql
          .exec<{ seq: number; record: string; dispatched: number }>(
            `SELECT seq, record, dispatched FROM outbox
             WHERE dispatched IS NOT NULL ORDER BY seq LIMIT 50`,
          )
          .toArray();
        if (rows.length === 0) {
          // 送っている間に積まれた記録があれば、もう 1 周する
          if (this.undispatchedCount() === 0) return;
          continue;
        }
        await this.env.DB.batch(
          rows.flatMap((row) =>
            this.statements(JSON.parse(row.record) as OutboxRecord, row.dispatched !== 1),
          ),
        );
        this.sql.exec(
          "DELETE FROM outbox WHERE seq <= ? AND dispatched IS NOT NULL",
          rows[rows.length - 1].seq,
        );
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * flush の 1 段め。まだ決めていない記録を DISPATCH_CHUNK 行ずつ読み、その中の「すること」を送り、送ったかの印を付ける
   * （区切りごとに印を付けるので、キューの sendBatch の上限（100 件）に当たらず、送れた区切りは送り直さない）
   */
  private async dispatchPending(): Promise<void> {
    while (await this.dispatchChunk());
  }

  /** まだ決めていない記録の 1 区切りを送り、印を付ける。区切りがあれば true */
  private async dispatchChunk(): Promise<boolean> {
    const rows = this.sql
      .exec<{ seq: number; record: string }>(
        "SELECT seq, record FROM outbox WHERE dispatched IS NULL ORDER BY seq LIMIT ?",
        DISPATCH_CHUNK,
      )
      .toArray();
    if (rows.length === 0) return false;
    const live = !isShadow(this.env.DIRECTOR_MODE);
    const sent: number[] = [];
    const actions: Action[] = [];
    for (const row of rows) {
      const r = JSON.parse(row.record) as OutboxRecord;
      if (live && r.kind === "action" && r.shadow === false) {
        actions.push(r.action);
        sent.push(row.seq);
      }
    }
    if (actions.length > 0) await this.dispatch(actions);
    for (const seq of sent) this.sql.exec("UPDATE outbox SET dispatched = 1 WHERE seq = ?", seq);
    this.sql.exec(
      "UPDATE outbox SET dispatched = 0 WHERE dispatched IS NULL AND seq <= ?",
      rows[rows.length - 1].seq,
    );
    return true;
  }

  private undispatchedCount(): number {
    return this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE dispatched IS NULL")
      .one().n;
  }

  /** 出来事を受けたときの書き込み。書けなくても出来事は受けたことにし、記録は残してアラームで書き直す */
  private async flushSafely(): Promise<void> {
    try {
      await this.flush();
    } catch (error) {
      console.error("指揮の記録を D1 に書けませんでした", error);
    }
  }

  /** 記録 1 つを D1 に書く文。記録の表の文に、回の行（runs）を書き直す文を足す（Issue #96） */
  private statements(record: OutboxRecord, shadow: boolean): D1PreparedStatement[] {
    const patch = runPatch(record);
    const own = this.statement(record, shadow);
    if (!patch) return own === null ? [] : [own];
    const run = runStatement(this.env.DB, this.repository, patch);
    return own === null ? [run] : [own, run];
  }

  private statement(record: OutboxRecord, shadow: boolean): D1PreparedStatement | null {
    // plan の回の終わりは、runs だけに書く（runPatch）
    if (record.kind === "run-end") return null;
    if (record.kind === "plan-review")
      return planReviewStatement(this.env.DB, this.repository, record);
    // ステータスの書き込みは director_actions に入れない（type の CHECK に無い。見直しの記録の actions に残る）
    if (record.kind === "action" && record.action.type === "status") return null;
    if (
      record.kind === "pull" ||
      record.kind === "revision" ||
      record.kind === "check" ||
      record.kind === "review"
    ) {
      return pullStatement(this.env.DB, this.repository, record);
    }
    if (record.kind === "echo") {
      return this.env.DB.prepare(
        "UPDATE github_events SET ignored = 'echo' WHERE delivery_id = ?",
      ).bind(record.deliveryId);
    }
    if (record.kind === "notice") {
      return this.env.DB.prepare(
        `INSERT INTO slack_notices (repository, id, kind, issue, reason, result, detail, at)
         VALUES (?, ?, 'dm', ?, ?, 'skipped', 'not-live', ?)
         ON CONFLICT (repository, id) DO NOTHING`,
      ).bind(this.repository, record.id, record.issue, record.reason, record.at);
    }
    if (record.kind === "approval-enter") {
      return this.env.DB.prepare(
        `INSERT INTO approval_waits
           (repository, id, issue, pr, sha, from_turn, entered_reason, entered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      ).bind(
        this.repository,
        record.id,
        record.issue,
        record.pr,
        record.sha,
        record.from,
        record.reason,
        record.at,
      );
    }
    if (record.kind === "approval-leave") {
      return this.env.DB.prepare(
        `UPDATE approval_waits SET left_at = ?, left_reason = ?, left_turn = ?
         WHERE id = ? AND left_at IS NULL`,
      ).bind(record.at, record.reason, record.to, record.id);
    }
    if (record.kind === "stale") {
      return this.env.DB.prepare(
        `INSERT INTO director_stale_events
           (repository, id, issue, event_type, event_at, last_at, delivery_id, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      ).bind(
        this.repository,
        record.id,
        record.issue,
        record.eventType,
        record.eventAt,
        record.lastAt,
        record.deliveryId,
        record.at,
      );
    }
    if (record.kind === "fire-attempt") {
      return this.env.DB.prepare(
        `INSERT INTO routine_fire_attempts
           (repository, id, issue, run, job, result, http_status, retry_after_seconds, session_id,
            called_at, port, detail, rate_limit_headers, rate_limit_remaining, rate_limit_reset_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           result = excluded.result, http_status = excluded.http_status,
           retry_after_seconds = excluded.retry_after_seconds, session_id = excluded.session_id,
           called_at = excluded.called_at, port = COALESCE(excluded.port, routine_fire_attempts.port),
           detail = COALESCE(excluded.detail, routine_fire_attempts.detail),
           rate_limit_headers = COALESCE(excluded.rate_limit_headers, routine_fire_attempts.rate_limit_headers),
           rate_limit_remaining = COALESCE(excluded.rate_limit_remaining, routine_fire_attempts.rate_limit_remaining),
           rate_limit_reset_at = COALESCE(excluded.rate_limit_reset_at, routine_fire_attempts.rate_limit_reset_at)
         WHERE excluded.result IS NOT NULL`,
      ).bind(
        this.repository,
        record.id,
        record.issue,
        record.run,
        record.job,
        record.result,
        record.httpStatus,
        record.retryAfterSeconds,
        record.sessionId,
        record.at,
        record.port ?? null,
        record.detail ?? null,
        record.rateLimitHeaders ?? null,
        record.rateLimitRemaining ?? null,
        record.rateLimitResetAt ?? null,
      );
    }
    if (record.kind === "claim") {
      return this.env.DB.prepare(
        `INSERT INTO routine_claims (repository, id, issue, run, job, claimed, session_id, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      ).bind(
        this.repository,
        record.id,
        record.issue,
        record.run,
        record.job,
        record.claimed ? 1 : 0,
        record.sessionId ?? null,
        record.at,
      );
    }
    if (record.kind === "done") {
      return this.env.DB.prepare(
        `INSERT INTO routine_dones
           (repository, id, issue, run, outcome, result, received_at,
            prereview_rounds, prereview_rejections, prereview_result, prereview_blocking)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      ).bind(
        this.repository,
        record.id,
        record.issue,
        record.run,
        record.outcome,
        record.result,
        record.at,
        record.prereview?.rounds ?? null,
        record.prereview?.rejections ?? null,
        record.prereview?.result ?? null,
        record.prereview?.blocking ?? null,
      );
    }
    // 起動の依頼の終わりの形は、runs だけに書く（routine_fires には書かない。Issue #96）
    if (record.kind === "fire") return null;
    if (record.kind === "transition") {
      return this.env.DB.prepare(
        `INSERT INTO turn_transitions
           (repository, id, issue, from_turn, to_turn, reason, run, delivery_id, at, processed_at, work)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      ).bind(
        this.repository,
        record.id,
        record.issue,
        record.from,
        record.to,
        record.reason,
        record.run,
        record.deliveryId,
        record.at,
        record.processedAt ?? null,
        record.work ?? "implement",
      );
    }
    const a = record.action;
    return this.env.DB.prepare(
      `INSERT INTO director_actions
         (repository, id, issue, type, run, job, label_add, label_remove, pr, sha, shadow, reason,
          delivery_id, at, processed_at, owner)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    ).bind(
      this.repository,
      record.id,
      a.issue,
      a.type,
      a.type === "fire" ? a.run : null,
      a.type === "fire" ? a.job : null,
      a.type === "label" ? JSON.stringify(a.add) : null,
      a.type === "label" ? JSON.stringify(a.remove) : null,
      a.type === "ready" ? a.pr : null,
      a.type === "ready" ? a.sha : null,
      shadow ? 1 : 0,
      record.reason,
      record.deliveryId,
      record.at,
      record.processedAt ?? null,
      record.owner ?? null,
    );
  }

  /**
   * アラームを、いちばん近い期限に掛け直す。期限も残った記録も無ければ外す。
   * 記録が残っているときは RETRY_MS 後より遅くしない。失敗の後は RETRY_MS 後に掛ける（期限が過ぎたままでも詰めて回さない）。
   */
  private async scheduleAlarm(now: number, failed: boolean): Promise<void> {
    const retry = now + RETRY_MS;
    const plan = this.planning();
    // plan: いちばん近い見直しの時刻（期限は plan の「次に見直す時刻」として見直しに積んである。Issue #136）
    let next = failed ? retry : plan ? this.planner.nextDue() : nextAlarm(this.loadActive());
    // Approve 待ちの DM の時刻（影でも、送らないと決めた記録を残すために起きる）
    const reminder = failed || plan ? null : this.nextReminder(now);
    if (reminder !== null) next = next === null ? reminder : Math.min(next, reminder);
    if (
      this.pendingCount() > 0 ||
      (!isShadow(this.env.DIRECTOR_MODE) && this.unsentNoticeCount(now) > 0)
    ) {
      next = next === null ? retry : Math.min(next, retry);
    }
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }
}

const encoder = new TextEncoder();

/** 推し量れない合言葉（32 バイトの乱数を base64url にしたもの） */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(text));
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes.buffer;
}

/**
 * PR・PR の版・チェック・レビューの記録を D1 に書く文（Issue #79）。どれも、同じ記録を 2 回書いても行は 1 つ。
 * 行はリポジトリ（repository。Issue #135）ごと。テストが、2 つのリポジトリの同じ番号を書いて確かめる
 */
export function pullStatement(
  db: D1Database,
  repository: string,
  record: Extract<OutboxRecord, { kind: "pull" | "revision" | "check" | "review" }>,
): D1PreparedStatement {
  if (record.kind === "pull") {
    const f = record.fact;
    // 今の姿は、updated_at が前より新しい（か同じ）出来事だけで書き直す。作った時刻・最初に Ready になった時刻は、早いほうを残す
    return db
      .prepare(
        `INSERT INTO pull_requests
           (repository, pr, issue, head_ref, author, opened_at, ready_at, merged_at, closed_at, merge_sha,
            updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository, pr) DO UPDATE SET
           ready_at = CASE
             WHEN pull_requests.ready_at IS NULL THEN excluded.ready_at
             WHEN excluded.ready_at IS NULL THEN pull_requests.ready_at
             ELSE MIN(pull_requests.ready_at, excluded.ready_at) END,
           issue = CASE WHEN fresh THEN COALESCE(excluded.issue, pull_requests.issue) ELSE pull_requests.issue END,
           head_ref = CASE WHEN fresh THEN excluded.head_ref ELSE pull_requests.head_ref END,
           author = CASE WHEN fresh THEN COALESCE(excluded.author, pull_requests.author) ELSE pull_requests.author END,
           opened_at = CASE
             WHEN pull_requests.opened_at IS NULL THEN excluded.opened_at
             WHEN excluded.opened_at IS NULL THEN pull_requests.opened_at
             ELSE MIN(pull_requests.opened_at, excluded.opened_at) END,
           merged_at = CASE WHEN fresh THEN excluded.merged_at ELSE pull_requests.merged_at END,
           closed_at = CASE WHEN fresh THEN excluded.closed_at ELSE pull_requests.closed_at END,
           merge_sha = CASE WHEN fresh THEN excluded.merge_sha ELSE pull_requests.merge_sha END,
           updated_at = CASE WHEN fresh THEN excluded.updated_at ELSE pull_requests.updated_at END`.replaceAll(
          "fresh",
          "(pull_requests.updated_at IS NULL OR excluded.updated_at >= pull_requests.updated_at)",
        ),
      )
      .bind(
        repository,
        f.pr,
        f.issue,
        f.headRef,
        f.author,
        f.openedAt,
        f.readyAt,
        f.mergedAt,
        f.closedAt,
        f.mergeSha,
        f.updatedAt,
      );
  }
  if (record.kind === "revision") {
    // seq・run・最初に見た時刻は、指揮が 1 度だけ決めたもの。差分の大きさは、分かったときに埋める（後の出来事の値で書き直す）
    return db
      .prepare(
        `INSERT INTO pr_revisions
           (repository, pr, sha, seq, issue, run, additions, deletions, changed_files, first_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository, pr, sha) DO UPDATE SET
           issue = COALESCE(pr_revisions.issue, excluded.issue),
           additions = COALESCE(excluded.additions, pr_revisions.additions),
           deletions = COALESCE(excluded.deletions, pr_revisions.deletions),
           changed_files = COALESCE(excluded.changed_files, pr_revisions.changed_files)`,
      )
      .bind(
        repository,
        record.pr,
        record.sha,
        record.seq,
        record.issue,
        record.run,
        record.additions,
        record.deletions,
        record.changedFiles,
        record.firstSeenAt,
      );
  }
  if (record.kind === "check") {
    const f = record.fact;
    return db
      .prepare(
        `INSERT INTO check_results
           (repository, id, pr, sha, name, app_slug, conclusion, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .bind(
        repository,
        f.id,
        f.pr,
        f.sha,
        f.name,
        f.appSlug,
        f.conclusion,
        f.startedAt,
        f.completedAt,
      );
  }
  const f = record.fact;
  return db
    .prepare(
      `INSERT INTO reviews
         (repository, id, pr, sha, reviewer, reviewer_kind, state, blocking_count, nonblocking_count,
          parsed, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      repository,
      f.id,
      f.pr,
      f.sha,
      f.reviewer,
      f.reviewerKind,
      f.state,
      f.blocking,
      f.nonblocking,
      f.parsed,
      f.submittedAt,
    );
}

/** 回の行（D1 の runs）に書く値。無い値は書き直さない（先に書いた値を残す。fire_failures だけは後の値で書き直す） */
export type RunPatch = {
  issue: number;
  run: number;
  job?: Job | null;
  requestedAt?: number;
  firedAt?: number;
  claimedAt?: number;
  endedAt?: number;
  endKind?: RunEndKind;
  outcome?: DoneOutcome;
  fireFailures?: number;
  sessionId?: string | null;
  /** 回の持ち主（Issue #125。いちばん先の起動の依頼のもの） */
  owner?: string;
};

/**
 * 記録から、回の行に書く値を決める（queries/rebuild-runs.sql と同じ決め方）。回に関わらない記録は null。
 * 起動の依頼（影の間のものも）・起動の依頼の終わりの形（起動した・あきらめた）・取れた /claim・受けた /done・回の終わりになる番の移り。
 * 起動をあきらめた回の終わり（fire-failed）は、番の移り（fire-failed・fire-timeout）で書く（番が先へ進んでいた回は、先の終わりのまま）。
 */
function runPatch(record: OutboxRecord): RunPatch | null {
  switch (record.kind) {
    case "action": {
      const a = record.action;
      if (a.type !== "fire") return null;
      return {
        issue: a.issue,
        run: a.run,
        job: a.job,
        requestedAt: record.processedAt ?? record.at,
        ...(record.owner ? { owner: record.owner } : {}),
      };
    }
    case "fire":
      return {
        issue: record.issue,
        run: record.run,
        job: record.job,
        ...(record.status === "fired"
          ? { firedAt: record.firedAt ?? record.at, sessionId: record.sessionId }
          : {}),
        ...(record.countFailures === false ? {} : { fireFailures: record.failures }),
      };
    case "run-end":
      return { issue: record.issue, run: record.run, endedAt: record.at, endKind: record.end };
    case "claim":
      if (!record.claimed) return null;
      return { issue: record.issue, run: record.run, job: record.job, claimedAt: record.at };
    case "done":
      if (record.result !== "accepted") return null;
      return {
        issue: record.issue,
        run: record.run,
        endedAt: record.at,
        endKind: "done",
        outcome: record.outcome,
      };
    case "transition":
      if (!record.ended) return null;
      return {
        issue: record.issue,
        run: record.ended.run,
        endedAt: record.processedAt ?? record.at,
        endKind: record.ended.kind,
      };
    default:
      return null;
  }
}

/** 回の行を書き直す文。終わりは、もう終わっていれば書き直さない（先の終わりを残す）。行はリポジトリ（Issue #135）ごと */
export function runStatement(db: D1Database, repository: string, p: RunPatch): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO runs
         (repository, issue, run, job, requested_at, fired_at, claimed_at, ended_at, end_kind, outcome,
          fire_failures, session_id, owner)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repository, issue, run) DO UPDATE SET
         job = COALESCE(runs.job, excluded.job),
         requested_at = COALESCE(runs.requested_at, excluded.requested_at),
         fired_at = COALESCE(runs.fired_at, excluded.fired_at),
         claimed_at = COALESCE(runs.claimed_at, excluded.claimed_at),
         ended_at = CASE WHEN runs.end_kind IS NULL THEN excluded.ended_at ELSE runs.ended_at END,
         outcome = CASE WHEN runs.end_kind IS NULL THEN excluded.outcome ELSE runs.outcome END,
         end_kind = COALESCE(runs.end_kind, excluded.end_kind),
         fire_failures = COALESCE(excluded.fire_failures, runs.fire_failures),
         session_id = COALESCE(runs.session_id, excluded.session_id),
         owner = COALESCE(runs.owner, excluded.owner)`,
    )
    .bind(
      repository,
      p.issue,
      p.run,
      p.job ?? null,
      p.requestedAt ?? null,
      p.firedAt ?? null,
      p.claimedAt ?? null,
      p.endedAt ?? null,
      p.endKind ?? null,
      p.outcome ?? null,
      p.fireFailures ?? null,
      p.sessionId ?? null,
      p.owner ?? null,
    );
}

/** plan の見直しの記録を D1 の plan_shadow に書く文（engine = plan。Issue #136。migrations/0024_plan_engine.sql） */
function planReviewStatement(
  db: D1Database,
  repository: string,
  r: PlanReviewRecord,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO plan_shadow
         (repository, id, issue, at, cause, outcome, detail, api_calls, phase, wait, job, actions,
          next_at, turn, work, run, passed, rule_phase, agree, status_name, status_category,
          want_category, status_differs, engine)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, 'plan')
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      repository,
      r.id,
      r.issue,
      r.at,
      r.cause,
      r.outcome,
      r.detail,
      r.calls,
      r.phase,
      r.wait,
      r.job,
      r.actions,
      r.nextAt,
      r.turn,
      r.work,
      r.run,
      r.passed,
      r.statusName,
      r.statusCategory,
      r.wantCategory,
      r.statusDiffers,
    );
}
