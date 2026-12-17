import { DurableObject } from "cloudflare:workers";

import {
  type FireRateLimit,
  type FireRequest,
  type LabelSync,
  type ReadyRequest,
} from "./core/dispatch.ts";
import { permissionFresh } from "./core/github.ts";
import { readsCheck } from "./core/observe.ts";
import {
  revisionOf,
  revisionRun,
  type CheckFact,
  type PrFact,
  type PullFact,
  type ReviewFact,
  type RunDone,
} from "./core/pulls.ts";
import {
  d1DrainEndsAt,
  d1Take,
  type D1PaceVars,
  d1WriteRowsPerHour,
  hourOf,
} from "./core/d1-pace.ts";
import { D1_DEAD_AFTER, isPermanentD1Error } from "./core/retry.ts";
import type { RunEndKind } from "./core/runs.ts";
import type { OwnerAnswer } from "./core/owner.ts";
import {
  EMPTY_OWNER,
  noteOwner,
  ownerOf as runOwnerOf,
  type OwnerRecord,
  type People,
} from "./core/person.ts";
import {
  allAccountsResting,
  allRestingUntil,
  judgeAccountRest,
  restNoticeId,
  type AccountRun,
} from "./core/account-rest.ts";
import {
  type AccountRest,
  candidatePorts,
  type FireWait,
  fireRetryDelay,
  fireWaitOf,
  fireWaitPort,
  type LimitedPortView,
  ownerAccounts,
  pickPort,
  portAccount,
  portSpent,
  restingPorts,
} from "./core/ports.ts";
import {
  fireAccountViews,
  fireHoldUntil,
  firePortViews,
  orderByRoom,
  type FireAccountView,
  type FireCalls,
  type FirePortView,
} from "./core/fire-budget.ts";
import {
  fireWaitedTooLong,
  outcomeFits,
  type ClaimInput,
  type DoneInput,
  type DoneOutcome,
} from "./core/run.ts";
import type { PreReview } from "./core/prereview.ts";
import { HUMAN_REMIND_MS } from "./core/rules.ts";
import {
  entryIdOf,
  remindId,
  type ApprovalEntry,
  type DmNotice,
  type HumanEntry,
  type HumanReason,
  type QueueStats,
  type RestNotice,
} from "./core/slack.ts";
import type { Action, Job, Turn, TurnEvent, Work } from "./core/types.ts";
import { sendActions } from "./dispatch.ts";
import {
  PlanEngine,
  type PlanReviewRecord,
  type PlanView,
  type RunEndRecord,
} from "./director-plan.ts";
import type { BoardSnapshot } from "./core/board.ts";
import { namingOf } from "./naming.ts";
import { READ_TIMEOUT_MS, type ReadEnv, type WriterAnswer } from "./observe.ts";
import { fetchWriter } from "./writer.ts";
import {
  accountRestMsOf,
  directorThrottleOf,
  directorUsageLimitsOf,
  fireBudgetOf,
  firePortOrderOf,
  limitsOf,
  portAccountsOf,
  portBookOf,
  refineLimitOf,
} from "./ports.ts";
import { axiomDelta, type AxiomCounts, ZERO_AXIOM_COUNTS } from "./core/axiom.ts";
import { meterMethods, SQL_USAGE_TABLE, SqlMeter, type SqlExec } from "./sql-meter.ts";
import { usageDay, usageView, type OpRows, type UsageView } from "./core/sql-usage.ts";
import {
  isFineRecord,
  isThrottled,
  nextThrottle,
  outboxAdmit,
  type ThrottleState,
} from "./core/throttle.ts";
import { repositoryOf } from "./repository.ts";
import {
  d1Recovery,
  mergeMark,
  throttleRecovery,
  type CatchUpCause,
  type CatchUpMark,
  type DeliveryReadFailure,
} from "./core/catch-up.ts";
import { countDroppedDeliveries } from "./deliveries.ts";
import { readSweep, type ReconcileEnv, type RunStatus } from "./sweep.ts";
import { sendNotices } from "./slack.ts";

/** 指揮は 1 つだけ。受け口も `/state` も、この名前の指揮を使う */
export const DIRECTOR_NAME = "main";

/** 記録を D1 に書けなかったとき・アラームの処理が失敗したときに、次のアラームを掛ける間 */
export const RETRY_MS = 60_000;

/**
 * 指揮に渡す出来事。deliveryId で重複を捨てる。出来事は「この Issue を見直せ」という合図としてだけ使う（docs/director.md）。
 * pull: PR・チェック・レビューの事実（core/pulls.ts）。台帳の pulls と、D1 の実体・事実の表に書く。
 * event が null のときは、事実だけを書く（番の出来事にならない出来事。issue は、引けなければ 0）。
 * receivedAt: 受け口が受けた時刻（PR の版を最初に見た時刻に使う。無ければ指揮の時刻）
 */
export type Delivery = {
  deliveryId: string;
  issue: number;
  event: TurnEvent | null;
  /** Issue の出来事の人（回の持ち主を決める。Issue #125。core/person.ts） */
  people?: People;
  pull?: PrFact;
  /** 土台のブランチが進んだ（Issue #270）。開いた PR のある Issue を見直す */
  baseMoved?: true;
  receivedAt?: number;
};

/**
 * D1 に書く記録の文（SQL と値）。受け口が D1 に書けなかった記録を、指揮の送り待ちに積んで後で書く（Issue #249）。
 * 文は、同じ記録を 2 回書いても 1 行になる形（`ON CONFLICT ... DO NOTHING` など）にする
 */
export type RecordStatement = { sql: string; params: (string | number | null)[] };

/**
 * 指揮が D1 に書けているか（`GET /state` の `d1`。Issue #249）。
 * failing: 最後の書き込みが失敗した・since: 今の状態（書ける・書けない）になった時刻（一度も書いていなければ null）・
 * error: 書けなくなったときの誤り（書けるときは null）・pending: 送り待ちの記録の数（D1 に書けない間は溜まる）・
 * undispatched: そのうち、まだ「すること」を送ったか決めていない数・dead: 何度書いても落ちたので、別の表へ移した記録の数・
 * writtenThisHour: この時間帯（時刻の時間帯）に D1 に書いた行の数・rowsPerHour: 1 時間に書く行の上限
 * （`D1_WRITE_ROWS_PER_HOUR`）・drainEndsAt: 今のペースで送り待ちを書き終える見込みの時刻（送り待ちが空なら null。Issue #284）
 */
export type D1Status = {
  failing: boolean;
  since: number | null;
  error: string | null;
  pending: number;
  undispatched: number;
  dead: number;
  writtenThisHour: number;
  rowsPerHour: number;
  drainEndsAt: number | null;
  /** 溜め置きの行の数の上限（Issue #321。細かい記録だけに効く） */
  outboxLimit: number;
  /** 今日（UTC）溜めずに捨てた細かい記録の数。overLimit: 上限に達していた・throttled: 絞っていた（Issue #321） */
  dropped: { day: string; overLimit: number; throttled: number };
};

/** 指揮が書く量を絞っているか（Issue #321。`GET /state` の `sqlUsage.throttle`） */
export type ThrottleView = { active: boolean; since: number | null; ratio: number };

/** 送り待ちの数を、1 行ずつ数える上限（それより多ければ番号の幅で数える。Issue #309） */
export const OUTBOX_COUNT_CAP = 50;

/** 1 回の flush で D1 に書く batch の数の上限（1 batch は 50 行。残りは次のアラームで続ける。Issue #249） */
export const FLUSH_MAX_BATCHES = 20;

/** flush が上限で止めたとき、続きを書くアラームまでの長さ */
export const DRAIN_MS = 1_000;

/** D1 に書けない間に、送り待ちの数をログに出す間隔（書けなくなったときは、すぐ出す） */
const D1_LOG_INTERVAL_MS = 10 * 60_000;

/**
 * 書けない状態から戻ったときの追いつき（Issue #327。`GET /state` の `catchUp`）。pending: まだ使っていない追いつき待ちの印。
 * last: 最後に使った印と、その回の結果（swept: 見直しに積んだ Issue の数・sweepStatus: 開いている Issue の一覧を読めたか・
 * dropped: since 以降に失敗した Webhook の配達の数（読めなければ null）・complete: since まで読み切ったか・
 * unreadable: 配達の一覧を読めなかった理由）
 */
export type CatchUpView = {
  pending: CatchUpMark | null;
  last: {
    cause: CatchUpCause;
    since: number;
    recoveredAt: number;
    ranAt: number;
    swept: number;
    sweepStatus: RunStatus;
    sweepDetail: string | null;
    dropped: number | null;
    complete: boolean;
    unreadable: DeliveryReadFailure | null;
  } | null;
};

/** flush が D1 に書けなかった印（flushSafely は、ログを noteD1 に任せる） */
class D1WriteError extends Error {}

/** 出来事を受けた答え。duplicate: 同じ配送の ID を前に受けた・accepted: 見直しの合図にした */
export type ReceiveResult = { duplicate: boolean; accepted: boolean };

/** 送り待ちの「すること」を送る 1 区切りの行の数（キューの sendBatch は 1 回に 100 件まで） */
const DISPATCH_CHUNK = 50;

/** 起動の手が空いた時間。この間に同じ依頼が来たら、後で受け直す（同じ依頼で `/fire` を 2 回呼ばない） */
export const FIRE_LEASE_MS = 2 * 60_000;

/** 回を起動した口（run_ports）を残す長さ（Issue #308。休みの見分けは、同じアカウントの新しい回だけを見る） */
const RUN_PORTS_KEEP_MS = 7 * 24 * 60 * 60_000;

/** 休みを決めるときに読む、同じアカウントの新しい回の数（Issue #308） */
const RUN_PORTS_JUDGE = 10;

/**
 * アカウントの休み（`GET /state` の accountRests。Issue #308）。owner: 口の持ち主（既定の口は null）・account: アカウントの名前・
 * until: 休みが解ける見込みの時刻・resting: まだ休みの中か（false は、終わりを過ぎて試しているところ）
 */
export type AccountRestView = {
  owner: string | null;
  account: string;
  until: number;
  resting: boolean;
};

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
  /** 受け口が D1 に書けなかった記録（Issue #249。文をそのまま後で書く） */
  | { kind: "d1"; statements: RecordStatement[]; at: number }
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
      /** false: 起動の失敗の数を runs に書かない（あきらめたが、その回をもう待っていなかった。無ければ書く） */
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
       * 影の間に、持ち主の口のアカウントがどれも休みになった、送らなかった知らせ（Issue #326。D1 の slack_notices に
       * kind rest・issue NULL・skipped で残す）。live のときは積まない（知らせは rest_notices から送り、結果はキューの受け手が残す）
       */
      kind: "rest-notice";
      id: string;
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

/** 影かどうか。設定の値（`DIRECTOR_MODE`）が "live" のときだけ影でない。ほかの値・値が無いときは影 */
export function isShadow(mode: string | undefined): boolean {
  return mode !== "live";
}

/**
 * 指揮。決め方は、今の姿を読んで決める形（src/director-plan.ts。判定は src/core/plan.ts・plan-ledger.ts。docs/director.md）。
 * 出来事・`/claim`・`/done`・起動の結果・ラベルを書き終えたことを、Issue ごとの見直しの合図にし、アラームで見直す。
 * 取った記録・起動の依頼・PR の版・回の持ち主・送る口は、ここに持つ。
 * 台帳と「書くはずの記録」は 1 つのトランザクションで SQLite に入れ、その後で D1 に書く。
 * D1 に書けなかった記録は SQLite に残り、次の出来事かアラームで書き直す（D1 の側は id で重複を捨てる）。
 */
export class Director extends DurableObject<Env> {
  private flushing = false;
  /** 直前の flush が、1 回に書く batch の上限で止めた（残りを DRAIN_MS 後に書く） */
  private draining = false;
  /** 直前の flush が、1 時間に書く行の上限で止めた。次に書ける時刻（次の時間帯の始まり。Issue #284） */
  private pacedUntil: number | null = null;
  /** D1 に書けないか（d1_status の写し。null は、まだ読んでいない） */
  private d1Failing: boolean | null = null;
  /** D1 に書けないことを、最後にログに出した時刻 */
  private d1LoggedAt = 0;
  /** 今の姿を読んで決める形（Issue #136） */
  private readonly planner: PlanEngine;
  /** SQLite の読み書きの行を数える包み（Issue #285。合図の終わりに sql_usage へ 1 回書く） */
  private readonly meter: SqlMeter;
  /** 書く量を絞っているか（throttle の表の写し。undefined は、まだ読んでいない。Issue #321） */
  private throttle: ThrottleState | null | undefined = undefined;
  /** 溜めずに捨てたことを、最後にログに出した日と理由（1 日 1 回だけ出す） */
  private dropLogged = new Set<string>();
  /** 追いつき待ちの印（catch_up の表の写し。undefined は、まだ読んでいない。Issue #327） */
  private catchUpPending: CatchUpMark | null | undefined = undefined;
  /** 追いつきの読み直しをしている間（同じ印で 2 回読まない） */
  private catchingUp = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.meter = new SqlMeter(ctx.storage.sql, () => this.now());
    // 作ったときのスキーマ作成の行は、次の合図の書き出しで `schema` として数える（Issue #309）
    this.meter.label("schema");
    // 数えを書く前に、絞るかを決める（Issue #321。絞っている間は数えを書かない）
    this.meter.setGate((written) => this.throttleGate(written));
    this.planner = new PlanEngine({
      sql: this.meter.sql,
      env: () => this.env,
      now: () => this.now(),
      transaction: (fn) => this.ctx.storage.transactionSync(fn),
      enqueue: (record) => this.enqueue(record),
      shadow: () => isShadow(this.env.DIRECTOR_MODE),
      limits: () => limitsOf(this.env),
      naming: () => namingOf(this.env),
      nextLabelSeq: (issue) => this.nextLabelSeq(issue),
      currentOwner: (issue) => this.currentOwner(issue),
      runOwner: (issue) => this.runOwner(issue),
      fixRunOwner: (issue) => this.fixRunOwner(issue),
      fireHold: (issue, job, now) => this.fireHold(issue, job, now),
      knownRefs: (issue) => this.knownRefs(issue),
      runFloor: (issue) => this.runFloor(issue),
      enterHuman: (issue, why, now) => this.enterHuman(issue, why, now),
      unclaimedExpired: (issue, run, now) => this.runResolved(issue, run, "unclaimed", now),
      githubFetch: (input, init) => this.githubFetch(input, init),
      isWriter: (login) => this.isWriter(login),
    });
    // 前の決まり（Issue #154 で消した）だけが使っていた表（issues・issue_clock・echo_expected・issue_labels・approval_entries・
    // director_meta）は、作らず、読み書きもしない（今ある表は残る。落とすマイグレーションは別にする）
    this.sql.exec(SQL_USAGE_TABLE);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS deliveries (
        delivery_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL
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
      -- PR ごとの台帳（Issue #79）。issue: ブランチから引いた Issue（引けなければ NULL）・head_sha: 頭の commit・
      -- open: 開いているか（1・0）・at: 書き直しに使った出来事の updated_at（古い出来事では書き直さない）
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
      -- 人待ちの入り（Issue #71）。人待ちにいる Issue ごとに 1 行。入るたびに作り直す。
      -- id: 入りごとの ID（DM の知らせの ID。配り直しでも同じ）・reason: 知らせる理由（core/slack.ts。NULL は知らせない）・
      -- since: 入った時刻（指揮の時計）・pr: 入った時の Issue の PR（無ければ NULL）・
      -- queued: DM の知らせをキューに渡したか（1: 渡した・送らないと決めた。0: まだ。渡せなければ次の書き込みで渡し直す）
      -- remind_at・reminded は後から足した列（下の addColumn。Issue #197）
      CREATE TABLE IF NOT EXISTS human_entries (
        issue INTEGER PRIMARY KEY,
        id TEXT NOT NULL,
        reason TEXT,
        since INTEGER NOT NULL,
        pr INTEGER,
        queued INTEGER NOT NULL
      );
    `);
    // 前からある指揮の表に、列を足す（行は壊さない）。
    // fires.started_at: 最初に起動を試みた時刻（無い行は、次に起動を始めるときに埋める。それまでは updated_at で数える）
    // claims.session_id: 回を取ったセッションが名乗った ID（生存の知らせを、Issue と回に結ぶ）
    const addColumn = (table: string, column: string, type: string) => {
      const columns = this.sql.exec(`SELECT * FROM ${table} LIMIT 0`).columnNames;
      if (!columns.includes(column)) {
        this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    };
    addColumn("fires", "started_at", "INTEGER");
    // fires.rate_limited: 上限（429）で起動を待たせている印（1: 待たせている。0・NULL: 起動中の借り・待っていない。Issue #201）。
    // lease_until は起動中の借りにも使うので、この印で見分ける。wait_port: 待たせた口の名前（1 つに決まらなければ NULL）
    addColumn("fires", "rate_limited", "INTEGER");
    addColumn("fires", "wait_port", "TEXT");
    addColumn("claims", "session_id", "TEXT");
    // human_entries.remind_at: 人待ちの再通知を送る時刻（Issue #197。入った時刻 + HUMAN_REMIND_MS。NULL は送らない。前からある行は NULL）
    // human_entries.reminded: 再通知をキューに渡したか（1: 渡した・送らないと決めた。0: まだ。前からある行は 0）
    addColumn("human_entries", "remind_at", "INTEGER");
    addColumn("human_entries", "reminded", "INTEGER NOT NULL DEFAULT 0");
    // labels.gave_up_seq・gave_up_at: 受け手が書くのをあきらめた、いちばん新しい写しの番号と時刻（無い行は NULL）
    addColumn("labels", "gave_up_seq", "INTEGER");
    addColumn("labels", "gave_up_at", "INTEGER");
    // outbox.dispatched: 「すること」を送ったか（1: 送った・0: 送らない記録・NULL: まだ決めていない。前からある行は NULL）。
    // 送るのを D1 に書くのより先に、送り待ちの量に依らず済ませる（Issue #79。flush）
    addColumn("outbox", "dispatched", "INTEGER");
    // outbox.failures: 送り待ちの先頭で、一時的でない誤りで D1 に書けなかった回数（Issue #249）
    addColumn("outbox", "failures", "INTEGER");
    // まだ決めていない記録を、送り待ちの量に依らず引く（Issue #249。D1 に書けない間は送り待ちが溜まる）
    this.sql.exec("CREATE INDEX IF NOT EXISTS outbox_dispatched ON outbox (dispatched, seq)");
    // pulls.head_ref: PR のブランチの名前（Issue #125。直しの回の /claim に、今ある PR のブランチを返す。無い行は NULL）
    addColumn("pulls", "head_ref", "TEXT");
    // 変更を求めるレビューの書き手について、GitHub に聞いた書き込みの権限（Issue #118）。login は小文字。
    // writer: 書き込みの権限があるか（1・0）・asked_at: 聞いた時刻（指揮の時計）。PERMISSION_CACHE_MS の間は聞き直さない。
    // 聞けなかった（上限・誤り）ことは覚えない（次のレビューで聞き直す）
    this.sql.exec(`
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
      -- 起動の口を呼んだ時刻（Issue #238）。口ごとに、数える時間の幅（FIRE_LIMIT_WINDOW_MINUTES）の中で呼んだ回数を数え、
      -- 残りが少なければリファインメントと実装を待たせる（core/fire-budget.ts）。幅の外へ出た行は、呼ぶたびに消す
      CREATE TABLE IF NOT EXISTS fire_calls (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        port TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      -- 指揮が D1 に書けているか（Issue #249。1 行だけ）。状態（書ける ⇔ 書けない）が変わったときだけ書く。
      -- failing: 1 なら書けない・since: その状態になった時刻・error: 書けなくなったときの誤り
      CREATE TABLE IF NOT EXISTS d1_status (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        failing INTEGER NOT NULL,
        since INTEGER NOT NULL,
        error TEXT
      );
      -- 書く量を絞っている印（Issue #321。1 行だけ）。day: 絞りに入った UTC の日付・since: 入った時刻。日が替われば消す
      CREATE TABLE IF NOT EXISTS throttle (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        day TEXT NOT NULL,
        since INTEGER NOT NULL
      );
      -- 追いつき待ちの印（Issue #327。1 行だけ）。書けない状態（D1 に書けない・書く量の絞り）から戻ったときに立て、印がある
      -- 最初のアラームで開いている Issue を全部見直しに積んで消す。cause: d1・throttle・since: 書けなくなった時刻・at: 戻った時刻
      CREATE TABLE IF NOT EXISTS catch_up (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cause TEXT NOT NULL,
        since INTEGER NOT NULL,
        at INTEGER NOT NULL
      );
      -- 最後の追いつきの結果（Issue #327。1 行だけ。GET /state の catchUp.last）。dropped: since 以降に失敗した Webhook の配達の
      -- 数（読めなければ NULL）・complete: since まで読み切ったら 1・unreadable: 配達の一覧を読めなかった理由
      CREATE TABLE IF NOT EXISTS catch_up_last (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cause TEXT NOT NULL,
        since INTEGER NOT NULL,
        recovered_at INTEGER NOT NULL,
        ran_at INTEGER NOT NULL,
        swept INTEGER NOT NULL,
        sweep_status TEXT NOT NULL,
        sweep_detail TEXT,
        dropped INTEGER,
        complete INTEGER NOT NULL,
        unreadable TEXT
      );
      -- 溜め置きに積まずに捨てた細かい記録の数（Issue #321。UTC の日ごと）。over_limit: 上限に達していた・throttled: 絞っていた
      CREATE TABLE IF NOT EXISTS outbox_drops (
        day TEXT PRIMARY KEY,
        over_limit INTEGER NOT NULL DEFAULT 0,
        throttled INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      -- 送り待ちの先頭で、一時的でない誤りで D1_DEAD_AFTER 回続けて落ちた記録（Issue #249。後ろを止めないよう、ここへ移す）
      CREATE TABLE IF NOT EXISTS outbox_dead (
        seq INTEGER PRIMARY KEY,
        record TEXT NOT NULL,
        error TEXT,
        moved_at INTEGER NOT NULL
      );
      -- 時間帯（時刻の時間帯）ごとに D1 に書いた行（文）の数と記録の数（Issue #284。書き戻しのペース。今より前の時間帯は消す）
      CREATE TABLE IF NOT EXISTS d1_writes (
        hour INTEGER PRIMARY KEY,
        rows INTEGER NOT NULL,
        records INTEGER NOT NULL DEFAULT 0
      );
      -- 回を起動した口（Issue #308）。起動できた回ごとに 1 行。owner・account: 口の持ち主（小文字のログイン名。既定の口は ''）と
      -- アカウントの名前（account を書いていない口は NULL）・fired_at: 起動した時刻・result: claimed（取る知らせが来た）・
      -- unclaimed（取る知らせが来ないまま期限切れ）・NULL（まだ分からない）。RUN_PORTS_KEEP_MS より古い行は、足すたびに消す
      CREATE TABLE IF NOT EXISTS run_ports (
        issue INTEGER NOT NULL,
        run INTEGER NOT NULL,
        port TEXT NOT NULL,
        owner TEXT NOT NULL,
        account TEXT,
        fired_at INTEGER NOT NULL,
        result TEXT,
        PRIMARY KEY (issue, run)
      );
      CREATE INDEX IF NOT EXISTS run_ports_account ON run_ports (owner, account, fired_at);
      -- アカウントの休み（Issue #308。core/account-rest.ts）。使用量の上限で休んだとみなしたアカウントごとに 1 行。
      -- 口ごとの起動の上限（429）の fire_ports とは、理由も解け方も違うので混ぜない。owner: 口の持ち主（既定の口は ''）・
      -- until: 休みの終わりの時刻（過ぎたら試す。試した回で取る知らせが来たら行を消す）・since: 休みにした時刻
      CREATE TABLE IF NOT EXISTS account_rests (
        owner TEXT NOT NULL,
        account TEXT NOT NULL,
        until INTEGER NOT NULL,
        since INTEGER NOT NULL,
        PRIMARY KEY (owner, account)
      );
      -- Axiom へ流した数（Issue #320。1 行だけ。docs/axiom.md）。受け口がキューに入れた件・受け手が送れた件・受け手が諦めた件・
      -- 1 件の記録だけで上限を超えて入れなかった記録・キューに入れられなかった件。D1 に書かず、ここに持つ（D1 の書き込みを増やさない）
      CREATE TABLE IF NOT EXISTS axiom_counts (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enqueued INTEGER NOT NULL DEFAULT 0,
        sent INTEGER NOT NULL DEFAULT 0,
        gave_up INTEGER NOT NULL DEFAULT 0,
        too_large INTEGER NOT NULL DEFAULT 0,
        enqueue_failed INTEGER NOT NULL DEFAULT 0
      );
      -- 持ち主の口のアカウントがどれも休みになった「ひと続き」と、その知らせ（Issue #326。core/account-rest.ts の allAccountsResting）。
      -- 持ち主ごとに 1 行。owner: account_rests と同じ（既定の口は ''）・since: 全部休みに入った時刻・id: 知らせの ID
      -- （restNoticeId）・queued: 知らせをキューに渡したら 1（影では送らない記録を積んで 1）。どれかの休みが解けたら行を消す
      CREATE TABLE IF NOT EXISTS rest_notices (
        owner TEXT PRIMARY KEY,
        since INTEGER NOT NULL,
        id TEXT NOT NULL,
        until INTEGER NOT NULL,
        queued INTEGER NOT NULL
      );
    `);
    this.planner.init();
    // 作り直された後の最初の呼び出し（アラームを含む）の前に、見直しの待ちに合うアラームを掛け直す（Issue #202。
    // 合図を台帳に書いた後、アラームを張る前に落ちても、残った待ちを流す）
    void ctx.blockConcurrencyWhile(() => this.ensureAlarm());
  }

  /** 今の時刻。指揮が時計を読むのはここだけ（テストで差し替える） */
  protected now(): number {
    return Date.now();
  }

  /**
   * 出来事を受ける。同じ配送の ID は 2 回めを捨てる。出来事は「この Issue を見直せ」という合図としてだけ使い、中身で番を変えない。
   * 事実（PR・チェック・レビュー・人）は台帳と D1 に書く。生存の知らせは、回の行に書くだけ（見直さない）
   */
  async receive(delivery: Delivery): Promise<ReceiveResult> {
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
      if (event !== null && delivery.people) {
        this.notePeople(delivery.issue, delivery.people, event.at);
      }
      // 土台が進んだら、開いた PR のある Issue（レビュー待ち・Approve 待ち）を、まとめて見直す（Issue #270）
      const moved = delivery.baseMoved === true ? this.planner.baseMoved(now) : 0;
      if (issue <= 0) return { duplicate: false, accepted: moved > 0 };
      // 見直しが読まないチェック（Pullfrog の実行そのもの・ほかの App のチェック）の終わりでは、見直さない（Issue #155）
      const pull = delivery.pull;
      if (pull?.kind === "check" && !readsCheck(pull, namingOf(this.env))) {
        return { duplicate: false, accepted: false };
      }
      // 番に関係のないラベルの付け外し（touch）も、ほかの出来事と同じく見直しの合図にする（まとめで 1 回。Issue #188）
      if (event?.type === "heartbeat") this.planner.alive(issue, event.run, now);
      else this.planner.signal(issue, event?.type ?? delivery.pull?.kind ?? "fact", true, now);
      return { duplicate: false, accepted: true };
    });
    await this.afterWrite(now);
    return result;
  }

  /**
   * 受け口が D1 に書けなかった記録を、送り待ちに積む（Issue #249）。D1 が戻ったら、ほかの記録と同じく古い順に書く。
   * ここでは D1 に書きに行かない（書けなかった直後なので）。送り待ちがあるので、アラームが RETRY_MS 後までに書き直す
   */
  async defer(statements: RecordStatement[]): Promise<void> {
    if (statements.length === 0) return;
    const now = this.now();
    this.enqueue({ kind: "d1", statements, at: now });
    await this.scheduleAlarm(now, false);
  }

  /** 指揮が D1 に書けているか・送り待ちの量（`GET /state` の `d1`。Issue #249。数は、聞かれたときだけ数える） */
  async d1Status(): Promise<D1Status> {
    const row = this.d1Row();
    const now = this.now();
    const counts = this.outboxCounts();
    const written = this.d1Written(now);
    const rowsPerHour = this.d1RowsPerHour();
    return {
      failing: row?.failing === 1,
      since: row?.since ?? null,
      error: row?.error ?? null,
      ...counts,
      dead: this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox_dead").one().n,
      writtenThisHour: written.rows,
      rowsPerHour,
      drainEndsAt: d1DrainEndsAt({
        pending: counts.pending,
        written: written.rows,
        records: written.records,
        limit: rowsPerHour,
        now,
      }),
      outboxLimit: directorThrottleOf(this.env).outboxLimit,
      dropped: this.dropsOf(usageDay(now)),
    };
  }

  /**
   * アラーム。時刻の来た見直しを流し、記録を D1 に書く。
   * 見直しと D1 への書き込みは、別々に例外を受ける（D1 に書けなくても、見直し・起動・期限は止めない。Issue #249）。
   * 見直しが失敗したときだけ、次のアラームを RETRY_MS 後に掛ける。D1 に書けないときは、いちばん近い見直しの時刻と
   * RETRY_MS 後の早い方に掛ける（送り待ちが残るので、RETRY_MS 後より遅くはならない）。
   */
  async alarm(): Promise<void> {
    let failed = false;
    // 読み書きの行は、見直し・送り待ちの書き戻し・そのほか（次のアラーム）に分けて数える（Issue #309）
    this.meter.label("review");
    try {
      await this.planner.runDue();
    } catch (error) {
      failed = true;
      console.error("指揮のアラームの見直しが失敗しました", error);
    }
    this.meter.label("outbox");
    try {
      // 何度書いても落ちる記録の回数は、アラームのときだけ数える（出来事のたびの flush では数えない）
      await this.flushSafely({ countFailures: true });
      // 書けない状態から戻った印があれば、開いている Issue を全部見直しに積む（Issue #327。D1 が戻ったのが今の flush でも）
      this.meter.label("catch-up");
      try {
        await this.catchUp();
      } catch (error) {
        failed = true;
        console.error("書けない状態から戻った後の読み直しが失敗しました", error);
      }
    } finally {
      this.meter.label("alarm");
      await this.scheduleAlarm(this.now(), failed);
    }
  }

  /**
   * Issue ごとの見直しの答えの控え（状態の名前・人待ちの理由・待ちの仕事・動いている回・次に見直す時刻。`GET /state` が返す）。
   * labelGaveUp: ラベルの写しの受け手が書くのをあきらめ、まだ後の写しで書き直していない写し（番号と時刻。無ければ null）。
   * 番号の小さい順
   */
  async planSnapshot(): Promise<
    (PlanView & { labelGaveUp: { seq: number; at: number } | null })[]
  > {
    const gaveUp = new Map(
      this.sql
        .exec<{ issue: number; gave_up_seq: number; gave_up_at: number }>(
          `SELECT issue, gave_up_seq, gave_up_at FROM labels
           WHERE gave_up_seq IS NOT NULL AND gave_up_at IS NOT NULL AND gave_up_seq > written_seq`,
        )
        .toArray()
        .map((r) => [r.issue, { seq: r.gave_up_seq, at: r.gave_up_at }] as const),
    );
    return this.planner.views().map((v) => ({ ...v, labelGaveUp: gaveUp.get(v.issue) ?? null }));
  }

  /**
   * 盤面（`GET /board`。Issue #172）に要る値: 見直しの答えの控えに持ち主を足したもの・この 1 時間の GitHub の読みの回数と上限・
   * 枠の上限。持ち主は、待ちは今の持ち主・ほかは回の持ち主（枠の数えと同じ選び方）
   */
  async boardSnapshot(): Promise<BoardSnapshot> {
    const now = this.now();
    const limits = limitsOf(this.env);
    const settings = {
      perOwner: limits.perOwner,
      refinePerOwner: refineLimitOf(this.env),
      total: limits.total,
    };
    return this.ctx.storage.transactionSync(() => ({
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
   * 毎時の突き合わせ。台帳に終わっていない回・解いていない人待ちがある Issue と、渡された Issue（開いていて合図のラベルがある）を、
   * 急がない見直しに積む。積んだ数を返す
   */
  async planSweep(issues: readonly number[]): Promise<number> {
    const now = this.now();
    const n = this.ctx.storage.transactionSync(() => this.planner.sweep(issues, now));
    if (n > 0) await this.scheduleAlarm(now, false);
    return n;
  }

  /** 書けない状態から戻ったときの追いつき（`GET /state` の `catchUp`。Issue #327） */
  async catchUpStatus(): Promise<CatchUpView> {
    const row = this.sql
      .exec<{
        cause: CatchUpCause;
        since: number;
        recovered_at: number;
        ran_at: number;
        swept: number;
        sweep_status: RunStatus;
        sweep_detail: string | null;
        dropped: number | null;
        complete: number;
        unreadable: DeliveryReadFailure | null;
      }>("SELECT * FROM catch_up_last WHERE id = 1")
      .toArray()[0];
    return {
      pending: this.catchUpMark(),
      last:
        row === undefined
          ? null
          : {
              cause: row.cause,
              since: row.since,
              recoveredAt: row.recovered_at,
              ranAt: row.ran_at,
              swept: row.swept,
              sweepStatus: row.sweep_status,
              sweepDetail: row.sweep_detail,
              dropped: row.dropped,
              complete: row.complete === 1,
              unreadable: row.unreadable,
            },
    };
  }

  /** 追いつき待ちの印（catch_up の表。最初の 1 回だけ読む。数えに入れない本物の SQLite で読み書きする） */
  private catchUpMark(): CatchUpMark | null {
    if (this.catchUpPending === undefined) {
      const row = this.ctx.storage.sql
        .exec<CatchUpMark>("SELECT cause, since, at FROM catch_up WHERE id = 1")
        .toArray()[0];
      this.catchUpPending = row ? { cause: row.cause, since: row.since, at: row.at } : null;
    }
    return this.catchUpPending;
  }

  /**
   * 書けない状態から戻ったので、追いつき待ちの印を立てる（Issue #327）。使う前の印があれば重ねる（core/catch-up.ts の mergeMark）。
   * 印は永続させ、指揮が作り直されても、印がある最初のアラームで 1 回だけ使う
   */
  private markCatchUp(mark: CatchUpMark): void {
    const next = mergeMark(this.catchUpMark(), mark);
    try {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO catch_up (id, cause, since, at) VALUES (1, ?, ?, ?)",
        next.cause,
        next.since,
        next.at,
      );
    } catch (error) {
      console.error("追いつき待ちの印を書けませんでした", error);
      return;
    }
    this.catchUpPending = next;
    console.log("書けない状態から戻ったので、開いている Issue を読み直します", next);
  }

  /**
   * 追いつき待ちの印があれば、毎時の突き合わせと同じ読み方（src/sweep.ts の readSweep）で開いている Issue と網の Issue を読み、
   * 同じ積み方（planSweep）で見直しに積み、印を下ろす（Issue #327）。同じ回に、書けなくなった時刻以降に失敗した Webhook の
   * 配達を数えて残す。一覧・配達を読めなくても、台帳と網の Issue は積み、印は下ろす（何度も読み直さない）。
   * 読んでいる間に新しい戻りで印が重なったら、その印は残す（次のアラームで使う）
   */
  private async catchUp(): Promise<void> {
    const mark = this.catchUpMark();
    if (mark === null || this.catchingUp) return;
    this.catchingUp = true;
    try {
      const env = this.env as unknown as ReconcileEnv;
      const fetcher: typeof fetch = (input, init) => this.githubFetch(input, init);
      const read = await readSweep(env, fetcher, this.now());
      const deliveries = await countDroppedDeliveries(env, fetcher, mark.since);
      const now = this.now();
      const swept = this.ctx.storage.transactionSync(() => {
        const n = this.planner.sweep(read.sweep, now);
        this.sql.exec(
          `INSERT OR REPLACE INTO catch_up_last (id, cause, since, recovered_at, ran_at, swept,
             sweep_status, sweep_detail, dropped, complete, unreadable)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          mark.cause,
          mark.since,
          mark.at,
          now,
          n,
          read.status,
          read.detail,
          deliveries.failed,
          deliveries.complete ? 1 : 0,
          deliveries.reason,
        );
        this.ctx.storage.sql.exec("DELETE FROM catch_up WHERE id = 1 AND at = ?", mark.at);
        return n;
      });
      const current = this.catchUpPending;
      if (current !== undefined && current !== null && current.at === mark.at) {
        this.catchUpPending = null;
      }
      console.log("書けない状態から戻った後の読み直しを終えました", {
        cause: mark.cause,
        swept,
        sweepStatus: read.status,
        dropped: deliveries.failed,
        unreadable: deliveries.reason,
      });
    } finally {
      this.catchingUp = false;
    }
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
      // その回を待っているかは、台帳の回の行で決める
      if (!this.planner.awaitingFire(request)) {
        // その回をもう待っていない依頼は終わり。口ごとの失敗も、もう要らない（Issue #128）
        this.clearPortTries(request);
        return { go: false, reason: "stale" };
      }
      // 起動を待つ長さの上限を過ぎていれば、呼ばずにあきらめて人の番にする（アラームより先に依頼が届いたとき）
      if (row && fireWaitedTooLong(row.started_at ?? row.updated_at, now)) {
        this.giveUpFire(request, row.failures, now);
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
        this.giveUpFire(request, row?.failures ?? 0, now);
        return { go: false, reason: "failed" };
      }
      // 試す順に、使い切っていない・上限（429）で待っていない口を選ぶ。どれも待っていれば、いちばん早く空く時刻まで待たせる
      // （ほかの人の口の起動は進む）。どれも使い切っていれば（設定が変わって口が減ったときなど）、呼ばずにあきらめて人の番にする
      const spent = this.spentPorts(request);
      const pick = pickPort(
        this.byRoom(candidates, request.job, now),
        spent,
        this.limitedPorts(now),
        this.restingPorts(candidates, now),
      );
      if (pick.kind === "none") {
        this.giveUpFire(request, row?.failures ?? 0, now);
        return { go: false, reason: "failed" };
      }
      if (pick.kind === "wait") {
        const limited = pick.until;
        this.holdFire(request, limited, now, { port: fireWaitPort(candidates, spent) });
        const retryAfterSeconds = Math.max(1, Math.ceil((limited - now) / 1000));
        return { go: false, reason: "busy", retryAfterSeconds };
      }
      const port = pick.port;
      this.holdFire(request, now + FIRE_LEASE_MS, now);
      this.countCall(port, now);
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
      await this.afterWrite(now);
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
          // 回を起動した口を残す（Issue #308。取る知らせが来ない回が同じアカウントで続いたら、そのアカウントを休ませる）
          this.recordRunPort(request, result.port, now);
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
        // 取るまでの期限は、起動できた時刻から数える（回の行に起動した時刻を書く）
        this.planner.fired(request, now);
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
      const candidates =
        port === null
          ? []
          : candidatePorts(this.runOwner(request.issue), request.job, portBookOf(this.env));
      const spent = this.spentPorts(request);
      const pick =
        port === null
          ? null
          : pickPort(
              this.byRoom(candidates, request.job, now),
              spent,
              this.limitedPorts(now),
              this.restingPorts(candidates, now),
            );
      const delay = fireRetryDelay(result, pick, port, portFailures, now);
      if (delay === null || fireWaitedTooLong(since, now)) {
        this.giveUpFire(request, failures, now);
        return { gaveUp: true, delaySeconds: null };
      }
      const delaySeconds = delay;
      // 上限で待たせるのは、どの口も上限で待っている（次の口が無い）か、口を知らない結果の 429 のとき（Issue #201）。
      // 同じ口でのやり直し（5xx の間を空ける）・すぐ次の口に移るときは、上限の待ちではない
      const rateLimited = pick === null ? result.kind === "rate-limited" : pick.kind === "wait";
      // 遅らせる間は印を持ったままにする（待つ間に同じ依頼の 2 通めが届いても、/fire を呼ばずに後へ回す）
      this.sql.exec(
        `UPDATE fires SET lease_until = ?, failures = ?, updated_at = ?, rate_limited = ?, wait_port = ?
         WHERE issue = ? AND run = ? AND job = ?`,
        now + delaySeconds * 1000,
        failures,
        now,
        rateLimited ? 1 : 0,
        rateLimited ? fireWaitPort(candidates, spent) : null,
        request.issue,
        request.run,
        request.job,
      );
      return { gaveUp: false, delaySeconds };
    });
    await this.afterWrite(now);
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
    await this.afterWrite(now);
  }

  /**
   * ラベルの写しを書いてよいかを決める（写しの受け手が GitHub に書く前に聞く）。
   * 写しは見直しで決めた今の姿との差分なので、いちばん新しい写しだけを書けばよい。
   * もっと新しい写しがある・もう書いた写しは捨てさせる。同じ Issue の別の写しを書いている間（LABEL_LEASE_MS）は、後で受け直させる。
   */
  async beginLabel(sync: LabelSync): Promise<BeginLabel> {
    const now = this.now();
    return this.ctx.storage.transactionSync((): BeginLabel => {
      const row = this.loadLabel(sync.issue);
      if (!row || sync.seq < row.seq || sync.seq <= row.written_seq) {
        return { go: false, reason: "stale" };
      }
      // 写しは今の姿との差分で、書いてよいかは見直しで決めた（Issue #136）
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
      return { go: true };
    });
  }

  /**
   * ラベルの写しを書き終えた（written: 書けた。書けなかったときは、書く手を空けるだけ）。
   * gaveUp: 受け手が、その写しを書くのをあきらめた（番号と時刻を残し、`GET /state` に出す）
   */
  async endLabel(sync: LabelSync, written: boolean, gaveUp = false): Promise<void> {
    const now = this.now();
    this.ctx.storage.transactionSync(() => {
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
        // 人待ちの理由のラベルを書き終えた・外し終えた時刻を台帳に書く（Issue #136）
        this.planner.labelWritten(sync, now);
      }
    });
    await this.scheduleAlarm(now, false);
  }

  /**
   * PR を Ready にする書き込みを、受け手があきらめた。Ready の失敗の人待ちに入り、見直す（今が人待ちなら入らない）
   */
  async readyFailed(request: ReadyRequest): Promise<void> {
    const now = this.now();
    this.ctx.storage.transactionSync(() => this.planner.readyFailed(request, now));
    await this.afterWrite(now);
  }

  /**
   * セッションの ID から、そのセッションが今取っている回を引く（生存の知らせに Issue と回が無いとき、受け口が聞く）。
   * `/claim` で名乗った ID で、まだ終わりを受けておらず、台帳でその回がまだ動いているときだけ返す。
   */
  async sessionRun(sessionId: string): Promise<{ issue: number; run: number } | null> {
    return this.planner.sessionRun(sessionId);
  }

  /**
   * Axiom へ流した数に足す（Issue #320。受け口は 1 回の受け取りにつき 1 回、受け手は 1 つの batch につき 1 回呼ぶ）。
   * 足す分が全部 0 なら書かない。負・整数でない値は 0 として扱う（core の axiomDelta）
   */
  async axiomCount(delta: Partial<AxiomCounts>): Promise<void> {
    const d = axiomDelta(delta);
    if (Object.values(d).every((v) => v === 0)) return;
    this.sql.exec(
      `INSERT INTO axiom_counts (id, enqueued, sent, gave_up, too_large, enqueue_failed)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         enqueued = enqueued + excluded.enqueued, sent = sent + excluded.sent,
         gave_up = gave_up + excluded.gave_up, too_large = too_large + excluded.too_large,
         enqueue_failed = enqueue_failed + excluded.enqueue_failed`,
      d.enqueued,
      d.sent,
      d.gaveUp,
      d.tooLarge,
      d.enqueueFailed,
    );
  }

  /** Axiom へ流した数（`GET /state` の axiom の元。Issue #320）。まだ 1 度も足していなければ全部 0 */
  async axiomCounts(): Promise<AxiomCounts> {
    const row = this.sql
      .exec<{
        enqueued: number;
        sent: number;
        gave_up: number;
        too_large: number;
        enqueue_failed: number;
      }>("SELECT enqueued, sent, gave_up, too_large, enqueue_failed FROM axiom_counts WHERE id = 1")
      .toArray()[0];
    if (!row) return { ...ZERO_AXIOM_COUNTS };
    return {
      enqueued: row.enqueued,
      sent: row.sent,
      gaveUp: row.gave_up,
      tooLarge: row.too_large,
      enqueueFailed: row.enqueue_failed,
    };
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
   * セッションが、回の持ち主として、まだ外へ送ってよいかを答える（`POST /owner`。読むだけ）。
   * ID ごとに、`/claim` で名乗った回のうち、いちばん新しく取ったものと、台帳から決める（止めた回は stale）。
   */
  async owner(sessionIds: readonly string[]): Promise<OwnerAnswer> {
    return this.planner.owner(sessionIds);
  }

  /**
   * 回を取る（`POST /claim`）。取れるのは、その回の先の 1 つだけ（台帳の回の行と、回ごとに 1 行の記録で決める）。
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
    await this.afterWrite(now);
    return result;
  }

  /** 回を取れるかを決め、取れたら記録する（claim のトランザクションの中で呼ぶ） */
  private claimSync(input: ClaimInput, token: string, tokenHash: string, now: number): ClaimResult {
    if (this.loadClaim(input.issue, input.run)) return { claimed: false };
    // いちばん新しい回で、まだ終わらず取られていなければ取れる（Issue #136）
    const job = this.planner.claim(input.issue, input.run, now);
    if (job === null) return { claimed: false };
    this.sql.exec(
      `INSERT INTO claims (issue, run, job, token_hash, claimed_at, session_id) VALUES (?, ?, ?, ?, ?, ?)`,
      input.issue,
      input.run,
      job,
      tokenHash,
      now,
      input.sessionId ?? null,
    );
    // 取る知らせが来た（Issue #308。そのアカウントの休みを解く・続いた期限切れを数え直す）
    this.runResolved(input.issue, input.run, "claimed", now);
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
      if (!this.planner.canFinish(input.issue, input.run)) {
        log("stale");
        return { ok: false, reason: "stale" };
      }
      // 終わり方が、回を取ったときの仕事に合わなければ受けない（終わり方を残さないので、合う終わり方で呼び直せる）
      if (!outcomeFits(row.job, input.outcome)) {
        log("mismatch");
        return { ok: false, reason: "mismatch" };
      }
      log("accepted");
      this.planner.finish(input.issue, input.run, input.outcome, now);
      this.sql.exec(
        "UPDATE claims SET outcome = ?, done_at = ? WHERE issue = ? AND run = ?",
        input.outcome,
        now,
        input.issue,
        input.run,
      );
      return { ok: true, outcome: input.outcome };
    });
    await this.afterWrite(now);
    return result;
  }

  /** その Issue の、係が知っている PR のブランチ（作り直しの `-r<n>` など、形から作れないものを含む） */
  private knownRefs(issue: number): string[] {
    return this.sql
      .exec<{ head_ref: string | null }>("SELECT head_ref FROM pulls WHERE issue = ?", issue)
      .toArray()
      .flatMap((r) => (r.head_ref === null ? [] : [r.head_ref]));
  }

  /**
   * 見直しが、レビューの書き手の書き込みの権限を知る（Issue #216）。覚え（reviewerPermission）があればそれを使い（GitHub に聞かない）、
   * 無ければ読み取りのトークンで GitHub に聞き（fetchWriter。READ_TIMEOUT_MS）、聞けた答えを覚える。聞けなければ writer は null
   */
  private async isWriter(login: string): Promise<WriterAnswer> {
    const cached = await this.reviewerPermission(login);
    if (cached !== null) return { writer: cached, asked: false };
    const writer = await fetchWriter(
      this.env as unknown as ReadEnv,
      login,
      (input, init) => this.githubFetch(input, init),
      READ_TIMEOUT_MS,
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
    await sendActions(this.env, actions);
  }

  /** D1 の記録の表のリポジトリの列に入れる値（Issue #135。src/repository.ts） */
  private get repository(): string {
    return repositoryOf(this.env);
  }

  /** SQLite の口（数える包み。Issue #285） */
  private get sql(): SqlExec {
    return this.meter.sql;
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
            : revisionRun(this.planner.currentRun(issue), this.lastDone(issue), seenAt),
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

  private loadLabel(issue: number): LabelRow | null {
    const rows = this.sql
      .exec<LabelRow>(
        "SELECT seq, written_seq, written_at, lease_seq, lease_until FROM labels WHERE issue = ?",
        issue,
      )
      .toArray();
    return rows[0] ?? null;
  }

  /** ラベルの写しに、Issue ごとの番号を付ける（いちばん新しい写しが、いちばん大きい番号） */
  private nextLabelSeq(issue: number): number {
    return this.sql
      .exec<{ seq: number }>(
        `INSERT INTO labels (issue, seq) VALUES (?, 1)
         ON CONFLICT (issue) DO UPDATE SET seq = seq + 1
         RETURNING seq`,
        issue,
      )
      .one().seq;
  }

  /**
   * その Issue で、前に使った回の番号のいちばん大きいもの（無ければ 0）。台帳を作るとき、起動する回をこれより上にする
   * （前の決まりの回や、捨てた台帳の回と、取った記録 claims の (issue, run) と D1 の runs の (repository, issue, run) で重ならない）。
   * 数えるのは、起動の依頼（fires）・取った記録（claims）と、前の決まりの台帳の表 issues の回（影の間の起動の依頼や、キューで失われた
   * 依頼の回は fires に無く、issues にだけある）。issues は前の決まりが作った表なので、無い指揮（新しく作った指揮）では数えない。
   * D1 の runs は読まない（台帳を作るのは指揮のトランザクションの中で、D1 は待たないと読めない。D1 の runs の回は、前の決まりの
   * issues の回か fires・claims の回を超えない）
   */
  private runFloor(issue: number): number {
    const legacy =
      this.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'issues'",
        )
        .one().n > 0;
    return (
      this.sql
        .exec<{ n: number | null }>(
          `SELECT MAX(run) AS n FROM (SELECT run FROM fires WHERE issue = ?
           UNION ALL SELECT run FROM claims WHERE issue = ?
           ${legacy ? "UNION ALL SELECT run FROM issues WHERE issue = ?" : ""})`,
          ...(legacy ? [issue, issue, issue] : [issue, issue]),
        )
        .one().n ?? 0
    );
  }

  /**
   * 起動の依頼を、まだ終わっていない形（pending）で持ち、until まで別の受け手に起動させない（同じ依頼で `/fire` を 2 回呼ばない）。
   * 最初に起動を試みた時刻（started_at）は、前からあればそのまま。
   * wait: 上限（429）で待たせるとき、待たせた口（Issue #201。上限の印を立てる）。null なら起動中の借りか、待たない（印を下ろす）
   */
  private holdFire(
    r: FireRequest,
    until: number,
    now: number,
    wait: { port: string | null } | null = null,
  ): void {
    this.sql.exec(
      `INSERT INTO fires (issue, run, job, status, lease_until, failures, updated_at, started_at, rate_limited, wait_port)
       VALUES (?, ?, ?, 'pending', ?, 0, ?, ?, ?, ?)
       ON CONFLICT (issue, run, job) DO UPDATE SET
         lease_until = excluded.lease_until, updated_at = excluded.updated_at,
         started_at = COALESCE(fires.started_at, excluded.started_at),
         rate_limited = excluded.rate_limited, wait_port = excluded.wait_port`,
      r.issue,
      r.run,
      r.job,
      until,
      now,
      now,
      wait === null ? 0 : 1,
      wait?.port ?? null,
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

  /** 口ごとの、数える時間の幅の中で呼んだ時刻（古い順。Issue #238） */
  private fireCalls(now: number): FireCalls {
    const since = now - fireBudgetOf(this.env).windowMs;
    const calls = new Map<string, number[]>();
    for (const row of this.sql
      .exec<{ port: string; at: number }>(
        "SELECT port, at FROM fire_calls WHERE at > ? ORDER BY at, seq",
        since,
      )
      .toArray()) {
      calls.set(row.port, [...(calls.get(row.port) ?? []), row.at]);
    }
    return calls;
  }

  /** 口を呼んだことを数える（幅の外へ出た行は消す。Issue #238） */
  private countCall(port: string, now: number): void {
    this.sql.exec("DELETE FROM fire_calls WHERE at <= ?", now - fireBudgetOf(this.env).windowMs);
    this.sql.exec("INSERT INTO fire_calls (port, at) VALUES (?, ?)", port, now);
  }

  /**
   * 試す口の並びを、口の選び方（FIRE_PORT_ORDER）で並べ直す（既定は、その仕事を呼べる口が先・残りが少ない口は後ろ。
   * 残りはアカウントの残りも含める。Issue #238・#306）
   */
  private byRoom(candidates: readonly string[], job: Job, now: number): string[] {
    return orderByRoom(
      candidates,
      this.fireCalls(now),
      job,
      fireBudgetOf(this.env),
      now,
      portAccountsOf(this.env),
      firePortOrderOf(this.env),
      this.limitedPorts(now),
    );
  }

  /**
   * 見直しが起動を決める前に聞く: 今の持ち主のその仕事の口が、どれも残りが少ない（429 の待ちの中を含む）なら、
   * 空くいちばん早い時刻（待たせる）。
   * 待たせないなら null（Issue #238。core/fire-budget.ts）
   */
  private fireHold(issue: number, job: Job, now: number): number | null {
    const candidates = candidatePorts(this.currentOwner(issue), job, portBookOf(this.env));
    // どのアカウントも休みなら、いちばん早く休みが解ける時刻まで待たせる（Issue #308。人待ちにしない）。
    // 回数の絞りには、休みの口を待っている口として渡す
    const resting = this.restingPorts(candidates, now);
    const blocked = new Map(this.limitedPorts(now));
    for (const [port, until] of resting) blocked.set(port, Math.max(blocked.get(port) ?? 0, until));
    return (
      fireHoldUntil(
        candidates,
        this.fireCalls(now),
        job,
        fireBudgetOf(this.env),
        now,
        blocked,
        portAccountsOf(this.env),
      ) ?? allRestingUntil(candidates, resting)
    );
  }

  /** アカウントの休み（Issue #308。休みの終わりを過ぎて、まだ解いていないものも含む） */
  private accountRests(): AccountRest[] {
    return this.sql
      .exec<{ owner: string; account: string; until: number }>(
        "SELECT owner, account, until FROM account_rests",
      )
      .toArray()
      .map((r) => ({ owner: r.owner === "" ? null : r.owner, account: r.account, until: r.until }));
  }

  /** 試す口のうち、休みのアカウントの口と休みの終わりの時刻（Issue #308） */
  private restingPorts(candidates: readonly string[], now: number): Map<string, number> {
    return restingPorts(candidates, portBookOf(this.env), this.accountRests(), now);
  }

  /** 回を起動した口を残す（Issue #308。古い行は消す） */
  private recordRunPort(r: FireRequest, port: string, now: number): void {
    const acc = portAccount(port, portBookOf(this.env));
    this.sql.exec("DELETE FROM run_ports WHERE fired_at < ?", now - RUN_PORTS_KEEP_MS);
    this.sql.exec(
      `INSERT INTO run_ports (issue, run, port, owner, account, fired_at, result) VALUES (?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (issue, run) DO UPDATE SET port = excluded.port, owner = excluded.owner,
         account = excluded.account, fired_at = excluded.fired_at, result = NULL`,
      r.issue,
      r.run,
      port,
      acc?.owner ?? "",
      acc?.account ?? null,
      now,
    );
  }

  /**
   * 回の結果が分かった（claimed: 取る知らせが来た・unclaimed: 取る知らせが来ないまま期限切れ。Issue #308）。
   * その回を起動した口のアカウントについて、休ませるか・解くかを決めて書く（core/account-rest.ts）。
   * account を書いていない口で起動した回・起動した口を残していない回は、何もしない
   */
  private runResolved(
    issue: number,
    run: number,
    result: "claimed" | "unclaimed",
    now: number,
  ): void {
    const row = this.sql
      .exec<{ owner: string; account: string | null }>(
        "SELECT owner, account FROM run_ports WHERE issue = ? AND run = ?",
        issue,
        run,
      )
      .toArray()[0];
    if (row === undefined) return;
    this.sql.exec(
      "UPDATE run_ports SET result = ? WHERE issue = ? AND run = ?",
      result,
      issue,
      run,
    );
    if (row.account === null) return;
    const runs: AccountRun[] = this.sql
      .exec<{ fired_at: number; result: string | null }>(
        `SELECT fired_at, result FROM run_ports WHERE owner = ? AND account = ?
         ORDER BY fired_at DESC LIMIT ?`,
        row.owner,
        row.account,
        RUN_PORTS_JUDGE,
      )
      .toArray()
      .map((r) => ({
        firedAt: r.fired_at,
        result: r.result === "claimed" || r.result === "unclaimed" ? r.result : "pending",
      }));
    const rest =
      this.sql
        .exec<{ until: number }>(
          "SELECT until FROM account_rests WHERE owner = ? AND account = ?",
          row.owner,
          row.account,
        )
        .toArray()[0] ?? null;
    const verdict = judgeAccountRest({ runs, rest, restMs: accountRestMsOf(this.env), now });
    if (verdict.kind === "lift") {
      this.sql.exec(
        "DELETE FROM account_rests WHERE owner = ? AND account = ?",
        row.owner,
        row.account,
      );
    } else if (verdict.kind === "rest") {
      this.sql.exec(
        `INSERT INTO account_rests (owner, account, until, since) VALUES (?, ?, ?, ?)
         ON CONFLICT (owner, account) DO UPDATE SET until = excluded.until, since = excluded.since`,
        row.owner,
        row.account,
        verdict.until,
        now,
      );
    }
    if (verdict.kind !== "keep") this.noteRestSpell(row.owner, now);
  }

  /**
   * 休ませた・休みを解いた後に、持ち主の「全部休み」のひと続きを書き直す（Issue #326）。
   * 全部休みに入ったばかりなら行を作り（知らせは sendPendingNotices が渡す。影なら送らない記録を積む）、
   * 全部休みでなくなった（どれかの休みが解けた）なら行を消す。休みが延びただけなら何もしない（2 回めを出さない）
   */
  private noteRestSpell(owner: string, now: number): void {
    const resting = new Set(
      this.sql
        .exec<{ account: string }>("SELECT account FROM account_rests WHERE owner = ?", owner)
        .toArray()
        .map((r) => r.account),
    );
    const all = allAccountsResting(
      ownerAccounts(owner === "" ? null : owner, portBookOf(this.env)),
      resting,
    );
    if (!all) {
      this.sql.exec("DELETE FROM rest_notices WHERE owner = ?", owner);
      return;
    }
    if (this.sql.exec("SELECT 1 FROM rest_notices WHERE owner = ?", owner).toArray().length > 0)
      return;
    const until = this.sql
      .exec<{ until: number }>(
        "SELECT MIN(until) AS until FROM account_rests WHERE owner = ?",
        owner,
      )
      .one().until;
    const id = restNoticeId(owner === "" ? null : owner, now);
    const shadow = isShadow(this.env.DIRECTOR_MODE);
    this.sql.exec(
      "INSERT INTO rest_notices (owner, since, id, until, queued) VALUES (?, ?, ?, ?, ?)",
      owner,
      now,
      id,
      until,
      shadow ? 1 : 0,
    );
    if (shadow) this.enqueue({ kind: "rest-notice", id, at: now });
  }

  /** 口ごとの、この時間の幅に呼んだ回数と、待たせている仕事（`GET /state`。Issue #238。待たせる判断はアカウントの残りも含める） */
  async firePorts(): Promise<FirePortView[]> {
    const now = this.now();
    return firePortViews(
      this.fireCalls(now),
      fireBudgetOf(this.env),
      now,
      portAccountsOf(this.env),
    );
  }

  /** アカウントごとの、この時間の幅に呼んだ回数・残り・待たせている仕事（`GET /state` の fireAccounts。Issue #306） */
  async fireAccounts(): Promise<FireAccountView[]> {
    const now = this.now();
    return fireAccountViews(
      this.fireCalls(now),
      fireBudgetOf(this.env),
      now,
      portAccountsOf(this.env),
    );
  }

  /**
   * 上限（429）の待ち（`GET /state`。Issue #201）。読むだけで書かない（過ぎた覚えを消す limitedPorts とは別）。
   * ports: 上限で待っている口と待つ終わりの時刻（過ぎた口は出さない）・waits: 上限で起動を待っている依頼の Issue と回と待ち
   */
  async fireLimits(): Promise<{
    ports: LimitedPortView[];
    waits: { issue: number; run: number; wait: FireWait }[];
    accountRests: AccountRestView[];
  }> {
    const now = this.now();
    const ports = this.sql
      .exec<{ port: string; limited_until: number }>(
        "SELECT port, limited_until FROM fire_ports WHERE limited_until > ? ORDER BY port",
        now,
      )
      .toArray()
      .map((r) => ({ port: r.port, limitedUntil: r.limited_until }));
    const waits = this.sql
      .exec<{ issue: number; run: number; lease_until: number | null; wait_port: string | null }>(
        `SELECT issue, run, lease_until, wait_port FROM fires
         WHERE status = 'pending' AND rate_limited = 1 AND lease_until > ?
         ORDER BY issue, run`,
        now,
      )
      .toArray()
      .flatMap((r) => {
        const wait = fireWaitOf(
          { rateLimited: true, leaseUntil: r.lease_until, port: r.wait_port },
          now,
        );
        return wait === null ? [] : [{ issue: r.issue, run: r.run, wait }];
      });
    // アカウントの休み（Issue #308）。resting: 休みの終わりの前（false は、終わりを過ぎて試しているところ）
    const accountRests = this.sql
      .exec<{ owner: string; account: string; until: number }>(
        "SELECT owner, account, until FROM account_rests ORDER BY owner, account",
      )
      .toArray()
      .map((r) => ({
        owner: r.owner === "" ? null : r.owner,
        account: r.account,
        until: r.until,
        resting: r.until > now,
      }));
    return { ports, waits, accountRests };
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

  /**
   * 起動をあきらめる（依頼を failed にする）。台帳でその回の起動をまだ待っていれば「起動の失敗」で終え、見直す（人待ちは plan が
   * 決める。Issue #136）。もう待っていなかった回には、起動の失敗の数を書かない（queries/rebuild-runs.sql と同じ）
   */
  private giveUpFire(request: FireRequest, failures: number, now: number): void {
    const ended = this.planner.fireGaveUp(request, now);
    this.updateFire(request, "failed", failures, now, null, null, undefined, ended);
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
      `UPDATE fires SET status = ?, lease_until = NULL, rate_limited = 0, wait_port = NULL, failures = ?,
         session_id = ?, session_url = ?, updated_at = ? WHERE issue = ? AND run = ? AND job = ?`,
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

  /**
   * 記録を送り待ちに積む。細かい記録（受け口が D1 に書けなかった記録）は、絞っている間と、送り待ちが上限
   * （DIRECTOR_OUTBOX_LIMIT）に達しているときは積まずに捨て、日ごとの数を数える（Issue #321）。番を変える記録はいつも積む
   */
  private enqueue(record: OutboxRecord): void {
    if (isFineRecord(record.kind)) {
      const now = this.now();
      const throttled = isThrottled(this.loadThrottle(), now);
      const verdict = outboxAdmit(
        record.kind,
        throttled ? 0 : this.outboxSpan(),
        directorThrottleOf(this.env).outboxLimit,
        throttled,
      );
      if (verdict !== "admit") {
        this.noteDrop(verdict, now);
        return;
      }
    }
    this.sql.exec("INSERT INTO outbox (record) VALUES (?)", JSON.stringify(record));
  }

  /**
   * 送り待ちの行の数の見積もり（番号の幅。主キーの両端の 2 行だけを読む。途中が抜けていれば数より大きい。Issue #321）。
   * 空なら 0
   */
  private outboxSpan(): number {
    return (
      this.sql
        .exec<{ n: number | null }>(
          "SELECT (SELECT seq FROM outbox ORDER BY seq DESC LIMIT 1) - (SELECT seq FROM outbox ORDER BY seq LIMIT 1) + 1 AS n",
        )
        .one().n ?? 0
    );
  }

  /** 積まずに捨てた細かい記録を、日ごとに数える（1 行の書き込み）。理由ごとに 1 日 1 回だけログに出す */
  private noteDrop(reason: "throttled" | "over-limit", now: number): void {
    const day = usageDay(now);
    const throttled = reason === "throttled" ? 1 : 0;
    this.sql.exec(
      `INSERT INTO outbox_drops (day, over_limit, throttled) VALUES (?, ?, ?)
       ON CONFLICT (day) DO UPDATE SET over_limit = over_limit + excluded.over_limit,
         throttled = throttled + excluded.throttled`,
      day,
      1 - throttled,
      throttled,
    );
    const key = `${day}:${reason}`;
    if (this.dropLogged.has(key)) return;
    this.dropLogged = new Set([key, ...[...this.dropLogged].filter((k) => k.startsWith(day))]);
    console.warn(
      reason === "throttled"
        ? "書く量を絞っているので、D1 に書けなかった記録を溜めずに捨てます（今日の 1 件め）"
        : "送り待ちが上限に達したので、D1 に書けなかった記録を溜めずに捨てます（今日の 1 件め）",
      { day, outboxLimit: directorThrottleOf(this.env).outboxLimit },
    );
  }

  /** その日に捨てた細かい記録の数 */
  private dropsOf(day: string): D1Status["dropped"] {
    const row = this.sql
      .exec<{ over_limit: number; throttled: number }>(
        "SELECT over_limit, throttled FROM outbox_drops WHERE day = ?",
        day,
      )
      .toArray()[0];
    return { day, overLimit: row?.over_limit ?? 0, throttled: row?.throttled ?? 0 };
  }

  /** 絞りの状態（throttle の表。最初の 1 回だけ読む。数えに入れない本物の SQLite で読み書きする） */
  private loadThrottle(): ThrottleState | null {
    if (this.throttle === undefined) {
      const row = this.ctx.storage.sql
        .exec<{ day: string; since: number }>("SELECT day, since FROM throttle WHERE id = 1")
        .toArray()[0];
      this.throttle = row ? { day: row.day, since: row.since } : null;
    }
    return this.throttle;
  }

  /**
   * 数えを書く前の関門（SqlMeter.flush から呼ぶ。Issue #321）。written: 今日の書き込みの行（この合図の分を含む）。
   * 割合がしきい値を超えたら絞りに入り、UTC の日が替わるまで絞る。絞っている間は false（数えを書かない）
   */
  private throttleGate(written: number): boolean {
    const now = this.now();
    const current = this.loadThrottle();
    const next = nextThrottle(current, {
      now,
      written,
      writtenLimit: directorUsageLimitsOf(this.env).writtenLimit,
      throttleRatio: directorThrottleOf(this.env).throttleRatio,
    });
    if (next !== current) {
      try {
        if (next === null) {
          this.ctx.storage.sql.exec("DELETE FROM throttle WHERE id = 1");
          console.log("日が替わったので、書く量の絞りを戻しました", { since: current?.since });
          // 絞りから戻ったので、すぐのアラームで開いている Issue を読み直す（Issue #327）
          const mark = throttleRecovery(current, next, now);
          if (mark !== null) {
            this.markCatchUp(mark);
            void this.ctx.storage.setAlarm(now);
          }
        } else {
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO throttle (id, day, since) VALUES (1, ?, ?)",
            next.day,
            next.since,
          );
          console.warn("今日の書き込みがしきい値を超えたので、日が替わるまで書く量を絞ります", {
            written,
            writtenLimit: directorUsageLimitsOf(this.env).writtenLimit,
            throttleRatio: directorThrottleOf(this.env).throttleRatio,
          });
        }
      } catch (error) {
        console.error("書く量の絞りの印を書けませんでした", error);
      }
      this.throttle = next;
    }
    return !isThrottled(next, now);
  }

  /**
   * 人待ちの入りを書き直す。why: 知らせる理由（null は知らせない）。
   * 理由のある入りは、入ってから HUMAN_REMIND_MS 後に再通知を 1 回送る（Issue #197。入り直すたびに作り直す）
   */
  private enterHuman(issue: number, why: HumanReason | null, now: number): void {
    const id = crypto.randomUUID();
    const shadow = isShadow(this.env.DIRECTOR_MODE);
    // その Issue の PR（いちばん新しいもの。閉じた PR も。PR が閉じて人待ちになったときに、その PR を示す）
    const pr =
      this.sql
        .exec<{ pr: number }>(
          "SELECT pr FROM pulls WHERE issue = ? ORDER BY pr DESC LIMIT 1",
          issue,
        )
        .toArray()[0]?.pr ?? null;
    this.sql.exec(
      `INSERT INTO human_entries (issue, id, reason, since, pr, queued, remind_at, reminded)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT (issue) DO UPDATE SET
         id = excluded.id, reason = excluded.reason, since = excluded.since, pr = excluded.pr,
         queued = excluded.queued, remind_at = excluded.remind_at, reminded = 0`,
      issue,
      id,
      why,
      now,
      pr,
      why === null || shadow ? 1 : 0,
      why === null ? null : now + HUMAN_REMIND_MS,
    );
    if (why !== null && shadow) this.enqueue({ kind: "notice", id, issue, reason: why, at: now });
  }

  /** Approve 待ちの Issue（毎時のまとめが読む）。入った古い順 */
  async approvalEntries(): Promise<ApprovalEntry[]> {
    return this.planner.approvals();
  }

  /**
   * 待ちの列と枠の数字（毎時のまとめが読む。Issue #193）。作業中・待ち・持ち主・上限は、着手の関門と同じ数え方
   * （plan_issues の番と枠の種類・作業中の Issue は回の持ち主・待ちの Issue は今の持ち主・リファインメントの枠を分ける）
   */
  async queueStats(): Promise<QueueStats> {
    return this.planner.queueStats();
  }

  /**
   * 今日（UTC）の SQLite の読み書きの行と、上限に対する割合・しきい値（`GET /state` の `sqlUsage` と毎時のまとめが読む。
   * Issue #285）。読むこと自体も今日の数えに入る
   */
  async sqlUsage(): Promise<
    UsageView & { alertRatio: number; byOp: Record<string, OpRows>; throttle: ThrottleView }
  > {
    const limits = directorUsageLimitsOf(this.env);
    const today = this.meter.today();
    const state = this.loadThrottle();
    const active = isThrottled(state, this.now());
    return {
      ...usageView(today.day, today.rowsRead, today.rowsWritten, limits),
      alertRatio: limits.alertRatio,
      byOp: today.ops,
      throttle: {
        active,
        since: active ? (state?.since ?? null) : null,
        ratio: directorThrottleOf(this.env).throttleRatio,
      },
    };
  }

  /**
   * 人待ちの Issue のうち、知らせる理由のもの（毎時のまとめが読む）。人待ちに入った古い順。
   * 影のときも返す（まとめの受け手が、影なら送らずに記録だけ残す）
   */
  async humanEntries(): Promise<HumanEntry[]> {
    return this.sql
      .exec<{ issue: number; reason: HumanReason; since: number }>(
        `SELECT h.issue, h.reason, h.since FROM human_entries h JOIN plan_issues i ON i.issue = h.issue
         WHERE h.reason IS NOT NULL AND i.phase = 'human-wait' ORDER BY h.since, h.issue`,
      )
      .toArray()
      .map((r) => ({ issue: r.issue, reason: r.reason, since: r.since }));
  }

  /**
   * その入り（id）が、まだ今の人待ちの入りか（Issue #71。DM の受け手が送る前に聞く）。人待ちから出た・入り直した後の古い知らせは
   * 送らない。再通知の ID（`:remind` 付き。Issue #197）は、印を外した入りの id で確かめる
   */
  async isHumanEntry(issue: number, id: string): Promise<boolean> {
    const found = this.sql
      .exec("SELECT 1 FROM human_entries WHERE issue = ? AND id = ?", issue, entryIdOf(id))
      .toArray();
    return found.length > 0 && this.planner.waitingNow(issue);
  }

  /** 影でないときに、DM の知らせを送る口（中身は slack.ts の sendNotices。テストで差し替える） */
  protected async notify(notices: (DmNotice | RestNotice)[]): Promise<void> {
    await sendNotices(this.env, notices);
  }

  /**
   * まだキューに渡していない DM の知らせを渡す（Issue #71）。渡せなくても例外を投げない（起動・ラベルの写しを止めない。
   * 送り待ちのまま残り、次の書き込みかアラームで渡し直す。受け手が知らせの ID で重複を捨てる）
   */
  private async sendPendingNotices(): Promise<void> {
    await this.sendDueReminders();
    await this.sendRestNotices();
    const rows = this.sql
      .exec<{ issue: number; id: string; reason: HumanReason; pr: number | null }>(
        "SELECT issue, id, reason, pr FROM human_entries WHERE queued = 0 ORDER BY since LIMIT ?",
        DISPATCH_CHUNK,
      )
      .toArray();
    if (rows.length === 0) return;
    if (isShadow(this.env.DIRECTOR_MODE)) return;
    try {
      await this.notify(
        rows.map((r) => ({ kind: "dm", id: r.id, issue: r.issue, reason: r.reason, pr: r.pr })),
      );
    } catch (error) {
      console.error("人待ちの知らせをキューに渡せませんでした", error);
      return;
    }
    for (const r of rows) {
      // 渡している間に入り直した（id が替わった）行は、新しい入りなので印を付けない
      this.sql.exec(
        "UPDATE human_entries SET queued = 1 WHERE issue = ? AND id = ?",
        r.issue,
        r.id,
      );
    }
  }

  /**
   * まだキューに渡していない休みの知らせを渡す（Issue #326。持ち主ごと・全部休みのひと続きごとに 1 回）。影では行を作るときに
   * 印を付けるので、ここには来ない。渡せなくても例外を投げない（残して、次の書き込みかアラームで渡し直す。受け手が ID で重複を捨てる）
   */
  private async sendRestNotices(): Promise<void> {
    const rows = this.sql
      .exec<{ owner: string; id: string; until: number }>(
        "SELECT owner, id, until FROM rest_notices WHERE queued = 0 ORDER BY since",
      )
      .toArray();
    if (rows.length === 0 || isShadow(this.env.DIRECTOR_MODE)) return;
    try {
      await this.notify(
        rows.map((r) => ({
          kind: "rest",
          id: r.id,
          owner: r.owner === "" ? null : r.owner,
          until: r.until,
        })),
      );
    } catch (error) {
      console.error("休みの知らせをキューに渡せませんでした", error);
      return;
    }
    // 渡している間に解けて入り直した（id が替わった）行は、新しいひと続きなので印を付けない
    for (const r of rows) {
      this.sql.exec("UPDATE rest_notices SET queued = 1 WHERE owner = ? AND id = ?", r.owner, r.id);
    }
  }

  /**
   * 時刻の来た人待ちの再通知を渡す（Issue #197。入りごとに 1 回。知らせの ID は入りの id に `:remind` を付けたもの）。
   * もう人待ちでない Issue の行は、送らずに印だけ付ける。影のときは送らず、送らないと決めた記録を積む。
   * 渡せなくても例外を投げない（送り待ちのまま残り、次の書き込みかアラームで渡し直す。受け手が知らせの ID で重複を捨てる）
   */
  private async sendDueReminders(): Promise<void> {
    const now = this.now();
    const rows = this.sql
      .exec<{ issue: number; id: string; reason: HumanReason; pr: number | null }>(
        `SELECT issue, id, reason, pr FROM human_entries
         WHERE reminded = 0 AND remind_at IS NOT NULL AND remind_at <= ? AND reason IS NOT NULL
         ORDER BY remind_at LIMIT ?`,
        now,
        DISPATCH_CHUNK,
      )
      .toArray();
    if (rows.length === 0) return;
    const mark = (r: { issue: number; id: string }) =>
      this.sql.exec(
        "UPDATE human_entries SET reminded = 1 WHERE issue = ? AND id = ?",
        r.issue,
        r.id,
      );
    const due = rows.filter((r) => {
      if (this.planner.waitingNow(r.issue)) return true;
      mark(r);
      return false;
    });
    if (due.length === 0) return;
    if (isShadow(this.env.DIRECTOR_MODE)) {
      for (const r of due) {
        this.enqueue({
          kind: "notice",
          id: remindId(r.id),
          issue: r.issue,
          reason: r.reason,
          at: now,
        });
        mark(r);
      }
      return;
    }
    try {
      await this.notify(
        due.map((r) => ({
          kind: "dm",
          id: remindId(r.id),
          issue: r.issue,
          reason: r.reason,
          pr: r.pr,
          remind: true,
        })),
      );
    } catch (error) {
      console.error("人待ちの再通知をキューに渡せませんでした", error);
      return;
    }
    // 渡している間に入り直した（id が替わった）行は、新しい入りなので印を付けない
    for (const r of due) mark(r);
  }

  /**
   * まだ来ていない人待ちの再通知の、いちばん近い時刻（無ければ null。Issue #197）。時刻の来た再通知は unsentNoticeCount が数え、
   * 渡せなければ RETRY_MS 後に渡し直す（過ぎた時刻でアラームを詰めて回さない）
   */
  private nextHumanReminder(now: number): number | null {
    return this.sql
      .exec<{ at: number | null }>(
        `SELECT MIN(remind_at) AS at FROM human_entries
         WHERE reminded = 0 AND remind_at IS NOT NULL AND remind_at > ? AND reason IS NOT NULL`,
        now,
      )
      .one().at;
  }

  /** まだキューに渡していない人待ちの知らせがあるか（時刻の来た再通知を含む。Issue #197。休みの知らせも。Issue #326） */
  private hasUnsentNotice(): boolean {
    if (this.sql.exec("SELECT 1 FROM rest_notices WHERE queued = 0 LIMIT 1").toArray().length > 0)
      return true;
    return (
      this.sql
        .exec(
          `SELECT 1 FROM human_entries
           WHERE queued = 0
              OR (reminded = 0 AND remind_at IS NOT NULL AND remind_at <= ? AND reason IS NOT NULL)
           LIMIT 1`,
          this.now(),
        )
        .toArray().length > 0
    );
  }

  /** 送り待ちに 1 行でも残っているか（数えない。送り待ちの量に依らず 1 行だけ読む。Issue #249） */
  private hasPending(): boolean {
    return this.sql.exec("SELECT 1 FROM outbox LIMIT 1").toArray().length > 0;
  }

  /** まだ「すること」を送ったか決めていない記録があるか（索引 outbox_dispatched で 1 行だけ読む） */
  private hasUndispatched(): boolean {
    return (
      this.sql.exec("SELECT 1 FROM outbox WHERE dispatched IS NULL LIMIT 1").toArray().length > 0
    );
  }

  /**
   * 送り待ちの数（`GET /state` と、間隔を置いたログだけで使う）。送り待ちを全部読まない（Issue #309）:
   * OUTBOX_COUNT_CAP 行までは数え、それより多ければ、番号の幅（最後の番号 − 最初の番号 + 1。主キーの両端だけを読む）を使う。
   * 送り待ちは古い順に消すので、幅は数と同じ（途中が抜けていれば、幅は数より大きい見積もり）。
   * まだ決めていない数は、索引 outbox_dispatched でその行だけを読む
   */
  private outboxCounts(): { pending: number; undispatched: number } {
    const head = this.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM (SELECT 1 FROM outbox LIMIT ?)",
        OUTBOX_COUNT_CAP + 1,
      )
      .one().n;
    const pending =
      head <= OUTBOX_COUNT_CAP
        ? head
        : Math.max(
            head,
            this.sql
              .exec<{ n: number }>(
                "SELECT (SELECT seq FROM outbox ORDER BY seq DESC LIMIT 1) - (SELECT seq FROM outbox ORDER BY seq LIMIT 1) + 1 AS n",
              )
              .one().n,
          );
    return {
      pending,
      undispatched: this.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE dispatched IS NULL")
        .one().n,
    };
  }

  /**
   * 積んだ記録を送り、D1 に書く。2 段に分ける（Issue #79）。
   * 1. まだ決めていない記録（dispatched が NULL）を 50 行ずつ全部読み、判定した時も今も影でない「すること」を送る口に渡し、
   *    送ったものに dispatched = 1、ほかに 0 を付ける。D1 より先に、送り待ちの量に依らず送る
   *    （D1 に書けない間に記録が溜まっても、起動・ラベルの写し・Ready が待たされない）。
   * 2. 決めた記録を古い順に 50 件ずつ D1 に書き、書けた分だけ消す（影の印は dispatched が 1 でないもの）。
   *    1 回に書く batch は FLUSH_MAX_BATCHES まで。残りは DRAIN_MS 後のアラームで続ける（Issue #249）。
   *    1 時間（時刻の時間帯）に書く行（文）の数は D1_WRITE_ROWS_PER_HOUR まで。超えるなら書かずに止め、次の時間帯の始まりに
   *    続ける（D1 が戻った後に、溜めた記録で戻った日の上限を使い切らない。Issue #284）。1 段めは止めない。
   * 送った「すること」は、D1 に書けなくても送り直さない（送る口に渡せたので）。送る口に渡せなければ例外を投げ、次に送り直す
   * （受け手が Issue・回・仕事で重複を捨てる。ラベルの写しは何度しても同じ）。
   * 読むのは、送り待ちの先頭の行と、まだ決めていない行だけ（索引 outbox_dispatched）。送り待ちが溜まっても、
   * 1 回に読む行の数は増えない（Issue #249）。
   * countFailures: 何度書いても落ちる誤りのとき、先頭の記録の落ちた回数を数える（アラームのときだけ。Issue #249）。
   */
  private async flush(o: { countFailures?: boolean } = {}): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    this.draining = false;
    this.pacedUntil = null;
    try {
      await this.sendPendingNotices();
      for (let batches = 0; ;) {
        await this.dispatchPending();
        // dispatched は古い順に付くので、まだ決めていない行は送り待ちの後ろにだけある。先頭から、決めた行だけを取る
        const head = this.sql
          .exec<{
            seq: number;
            record: string;
            dispatched: number | null;
            failures: number | null;
          }>("SELECT seq, record, dispatched, failures FROM outbox ORDER BY seq LIMIT 50")
          .toArray();
        const end = head.findIndex((r) => r.dispatched === null);
        const decided = end === -1 ? head : head.slice(0, end);
        if (decided.length === 0) {
          // 送っている間に積まれた記録があれば、もう 1 周する
          if (!this.hasUndispatched()) return;
          continue;
        }
        if (batches >= FLUSH_MAX_BATCHES) {
          this.draining = true;
          return;
        }
        // 1 時間に書く行の上限（Issue #284）。この時間帯の残りの枠に収まる分だけ書き、1 つも書けなければ止める
        const now = this.now();
        const statements = decided.map((row) => this.rowStatements(row));
        const pace = d1Take(
          this.d1Written(now, true).rows,
          this.d1RowsPerHour(),
          statements.map((s) => s.length),
          now,
        );
        if (pace.nextAt !== null) {
          this.pacedUntil = pace.nextAt;
          return;
        }
        const rows = decided.slice(0, pace.take);
        const batch = statements.slice(0, pace.take).flat();
        batches++;
        try {
          await this.env.DB.batch(batch);
        } catch (error) {
          // 一時的でない誤りなら、先頭の記録だけを書いてみて、何度書いても落ちる記録なら別の表へ移す（後ろを止めない）
          if (
            o.countFailures === true &&
            isPermanentD1Error(errorMessage(error)) &&
            (await this.isolateHead(rows[0]))
          ) {
            continue;
          }
          this.noteD1(error);
          throw new D1WriteError(errorMessage(error));
        }
        this.noteD1(null);
        this.ctx.storage.transactionSync(() => {
          this.noteD1Written(now, batch.length, rows.length);
          this.sql.exec(
            "DELETE FROM outbox WHERE seq <= ? AND dispatched IS NOT NULL",
            rows[rows.length - 1].seq,
          );
        });
      }
    } finally {
      this.flushing = false;
    }
  }

  private rowStatements(row: { record: string; dispatched: number | null }): D1PreparedStatement[] {
    return this.statements(JSON.parse(row.record) as OutboxRecord, row.dispatched !== 1);
  }

  /** 1 時間に D1 に書く行の上限（`D1_WRITE_ROWS_PER_HOUR`。Issue #284） */
  private d1RowsPerHour(): number {
    return d1WriteRowsPerHour(this.env as unknown as D1PaceVars);
  }

  /**
   * この時間帯に D1 に書いた行（文）の数と記録の数（Issue #284）。prune: 今より前の時間帯の行を消す（flush のときだけ。
   * `/state` は読むだけ）
   */
  private d1Written(now: number, prune = false): { rows: number; records: number } {
    const hour = hourOf(now);
    if (prune) this.sql.exec("DELETE FROM d1_writes WHERE hour < ?", hour);
    return (
      this.sql
        .exec<{
          rows: number;
          records: number;
        }>("SELECT rows, records FROM d1_writes WHERE hour = ?", hour)
        .toArray()[0] ?? { rows: 0, records: 0 }
    );
  }

  /** D1 に書けた行（文）の数と記録の数を、この時間帯に足す（Issue #284） */
  private noteD1Written(now: number, rows: number, records: number): void {
    this.sql.exec(
      `INSERT INTO d1_writes (hour, rows, records) VALUES (?, ?, ?)
       ON CONFLICT (hour) DO UPDATE SET rows = rows + excluded.rows, records = records + excluded.records`,
      hourOf(now),
      rows,
      records,
    );
  }

  /**
   * 送り待ちの先頭の記録だけを D1 に書く（50 行の batch が、一時的でない誤りで落ちたとき。Issue #249）。
   * 書けたら消して true（後ろへ進める）。一時的でない誤りで落ちたら回数を数え、D1_DEAD_AFTER 回に達したら outbox_dead へ
   * 移して true。ほかは false（50 行の batch の誤りとして扱う）
   */
  private async isolateHead(row: {
    seq: number;
    record: string;
    dispatched: number | null;
    failures: number | null;
  }): Promise<boolean> {
    let statements: D1PreparedStatement[] = [];
    try {
      statements = this.rowStatements(row);
      if (statements.length > 0) await this.env.DB.batch(statements);
    } catch (error) {
      const message = errorMessage(error);
      if (!isPermanentD1Error(message)) return false;
      const failures = (row.failures ?? 0) + 1;
      if (failures < D1_DEAD_AFTER) {
        this.sql.exec("UPDATE outbox SET failures = ? WHERE seq = ?", failures, row.seq);
        return false;
      }
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(
          `INSERT INTO outbox_dead (seq, record, error, moved_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (seq) DO NOTHING`,
          row.seq,
          row.record,
          message.slice(0, 200),
          this.now(),
        );
        this.sql.exec("DELETE FROM outbox WHERE seq = ?", row.seq);
      });
      console.error("何度書いても D1 に書けない記録を、送り待ちから outbox_dead へ移しました", {
        seq: row.seq,
        error: message.slice(0, 200),
      });
      return true;
    }
    this.ctx.storage.transactionSync(() => {
      this.noteD1Written(this.now(), statements.length, 1);
      this.sql.exec("DELETE FROM outbox WHERE seq = ?", row.seq);
    });
    return true;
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

  private d1Row(): { failing: number; since: number; error: string | null } | undefined {
    return this.sql
      .exec<{ failing: number; since: number; error: string | null }>(
        "SELECT failing, since, error FROM d1_status WHERE id = 1",
      )
      .toArray()[0];
  }

  /**
   * 台帳に書いた後の続き。先にアラームを張り（D1 に書く間に指揮が作り直されても、見直しの待ちが残ったまま眠らない。
   * Issue #202）、記録を D1 に書いてから、いちばん近い期限に掛け直す
   */
  private async afterWrite(now: number): Promise<void> {
    await this.ensureAlarm();
    await this.flushSafely();
    await this.scheduleAlarm(now, false);
  }

  /**
   * 見直しの待ち（plan_pending）があるのに、アラームが無いか、いちばん近い待ちより遅ければ、その時刻に掛け直す（早めるだけで、
   * 外さない・遅らせない）。期限が過ぎた待ちは、すぐ鳴る。指揮を作ったときと、台帳に書いた直後（D1 に書く前）に呼ぶ（Issue #202）
   */
  private async ensureAlarm(): Promise<void> {
    // 追いつき待ちの印が残っていれば（印を立てた後に作り直された）、すぐ鳴らす（Issue #327）
    const next = this.catchUpMark() !== null ? this.now() : this.planner.nextDue();
    if (next === null) return;
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > next) await this.ctx.storage.setAlarm(next);
  }

  /**
   * D1 に書けた（error が null）・書けなかったことを覚える（`d1Status`）。状態（書ける ⇔ 書けない）が変わったときだけ書く
   * （D1 が元気な日に、出来事のたびに書かない。Issue #249）。
   * 書けないときのログは、書けなくなったときと、D1_LOG_INTERVAL_MS ごとに出す（送り待ちの数を添える）
   */
  private noteD1(error: unknown): void {
    const failing = error !== null;
    if (this.d1Failing === null) this.d1Failing = this.d1Row()?.failing === 1;
    const now = this.now();
    const changed = this.d1Failing !== failing;
    if (changed) {
      // 書けない → 書ける、なら、書けなくなった時刻を読んでから書き換える（追いつきの印。Issue #327）
      const before = failing ? undefined : this.d1Row();
      this.sql.exec(
        `INSERT INTO d1_status (id, failing, since, error) VALUES (1, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           failing = excluded.failing, since = excluded.since, error = excluded.error`,
        failing ? 1 : 0,
        now,
        failing ? errorMessage(error).slice(0, 200) : null,
      );
      this.d1Failing = failing;
      const mark =
        before === undefined
          ? null
          : d1Recovery({ failing: before.failing === 1, since: before.since }, failing, now);
      if (mark !== null) this.markCatchUp(mark);
    }
    if (!failing) {
      if (changed) console.log("指揮が D1 に書けるようになりました");
      return;
    }
    if (changed || now - this.d1LoggedAt >= D1_LOG_INTERVAL_MS) {
      this.d1LoggedAt = now;
      console.error("指揮の記録を D1 に書けませんでした", this.outboxCounts(), error);
    }
  }

  /**
   * 積んだ記録を送り、D1 に書く。書けなくても例外を投げない（出来事は受けたことにし、記録は残してアラームで書き直す）。
   * D1 に書けないときのログは noteD1 が間隔を置いて出す。ほか（送る口に渡せないなど）は、ここで出す
   */
  private async flushSafely(o: { countFailures?: boolean } = {}): Promise<void> {
    try {
      await this.flush(o);
    } catch (error) {
      if (!(error instanceof D1WriteError)) console.error("指揮の記録を送れませんでした", error);
    }
  }

  /** 記録 1 つを D1 に書く文。記録の表の文に、回の行（runs）を書き直す文を足す（Issue #96） */
  private statements(record: OutboxRecord, shadow: boolean): D1PreparedStatement[] {
    if (record.kind === "d1") {
      return record.statements.map((s) => this.env.DB.prepare(s.sql).bind(...s.params));
    }
    const patch = runPatch(record);
    const own = this.statement(record, shadow);
    if (!patch) return own === null ? [] : [own];
    const run = runStatement(this.env.DB, this.repository, patch);
    return own === null ? [run] : [own, run];
  }

  private statement(record: OutboxRecord, shadow: boolean): D1PreparedStatement | null {
    // 回の終わり（期限切れ・起動の失敗・止めた）は、runs だけに書く（runPatch）
    if (record.kind === "run-end") return null;
    if (record.kind === "plan-review")
      return planReviewStatement(this.env.DB, this.repository, record);
    // ステータスの書き込みは director_actions に入れない（type の CHECK に無い。見直しの記録の actions に残る）
    if (record.kind === "action" && record.action.type === "status") return null;
    // コメントの書き込みも director_actions に入れない（type の CHECK に無い）。見直しの記録の actions に残る（Issue #332）
    if (record.kind === "action" && record.action.type === "comment") return null;
    if (
      record.kind === "pull" ||
      record.kind === "revision" ||
      record.kind === "check" ||
      record.kind === "review"
    ) {
      return pullStatement(this.env.DB, this.repository, record);
    }
    if (record.kind === "notice") {
      return this.env.DB.prepare(
        `INSERT INTO slack_notices (repository, id, kind, issue, reason, result, detail, at)
         VALUES (?, ?, 'dm', ?, ?, 'skipped', 'not-live', ?)
         ON CONFLICT (repository, id) DO NOTHING`,
      ).bind(this.repository, record.id, record.issue, record.reason, record.at);
    }
    if (record.kind === "rest-notice") {
      return this.env.DB.prepare(
        `INSERT INTO slack_notices (repository, id, kind, issue, reason, result, detail, at)
         VALUES (?, ?, 'rest', NULL, NULL, 'skipped', 'not-live', ?)
         ON CONFLICT (repository, id) DO NOTHING`,
      ).bind(this.repository, record.id, record.at);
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
    // 前の決まり（Issue #154 で消した）の記録（echo・stale）が送り待ちに残っていても、書かずに捨てる
    if (record.kind !== "action") return null;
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
    // いちばん近い見直しの時刻（期限は plan の「次に見直す時刻」として見直しに積んである。Issue #136）
    let next = failed ? retry : this.planner.nextDue();
    // 人待ちの再通知の時刻（Issue #197。影のときも、送らないと決めた記録を残すために鳴らす）
    const remind = this.nextHumanReminder(now);
    if (!failed && remind !== null) next = next === null ? remind : Math.min(next, remind);
    // 1 時間に書く行の上限で止めている間は、送り待ちの書き直しを、次に書ける時刻（次の時間帯の始まり）まで待つ（Issue #284）
    const paced = this.pacedUntil !== null && this.pacedUntil > now ? this.pacedUntil : null;
    const pending = this.hasPending();
    if (pending && paced !== null) next = next === null ? paced : Math.min(next, paced);
    if (
      (pending && paced === null) ||
      (!isShadow(this.env.DIRECTOR_MODE) && this.hasUnsentNotice())
    ) {
      next = next === null ? retry : Math.min(next, retry);
    }
    // flush が上限で止めた（D1 が戻った後の溜まった記録）なら、続きをすぐ書く
    if (this.draining) next = Math.min(next ?? now + DRAIN_MS, now + DRAIN_MS);
    // 書けない状態から戻った印があれば、すぐのアラームで読み直す（Issue #327。読み直しが失敗した回は RETRY_MS 後）
    if (!failed && this.catchUpMark() !== null) next = now;
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  static {
    // RPC の 1 回の呼び出し・alarm() の 1 回を合図として、終わりに読み書きの行を 1 回だけ書く（Issue #285）
    meterMethods(Director.prototype, (self) => self.meter, [
      "now",
      "throttleGate",
      "loadThrottle",
      "markCatchUp",
      "catchUpMark",
    ]);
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
 * 記録から、回の行に書く値を決める。回に関わらない記録は null。
 * 起動の依頼（影の間のものも）・起動の依頼の終わりの形（起動した・あきらめた）・取れた /claim・受けた /done・回の終わり
 * （期限切れ・起動の失敗・止めた。見直しが決めた run-end）。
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

/**
 * 見直しの記録を D1 の plan_shadow に書く文（engine = plan。Issue #136。migrations/0024_plan_engine.sql）。影（Issue #154 で消した）
 * だけが使っていた列（turn・work・passed・rule_phase・agree）は NULL
 */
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
          want_category, status_differs, engine, read_ms, total_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL, ?, ?, ?, ?, 'plan', ?, ?)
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
      r.run,
      r.statusName,
      r.statusCategory,
      r.wantCategory,
      r.statusDiffers,
      r.readMs,
      r.totalMs,
    );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
