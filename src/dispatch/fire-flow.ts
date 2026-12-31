import type { SqlExec } from "../d1/sql-meter.ts";
import type { BeginFire, FireOutcome, FireResult } from "../director/contract.ts";
import type { AccountRestStore } from "./account-rest-store.ts";
import { issueLaunch } from "./claim-store.ts";
import type { FireRequest } from "./core/dispatch.ts";
import {
  candidatePorts,
  fireRetryDelay,
  fireWaitPort,
  pickPort,
  type PortPick,
} from "./core/ports.ts";
import { fireWaitedTooLong } from "./core/run.ts";
import {
  FIRE_LEASE_MS,
  type FireAgainRecord,
  type FireAttemptRecord,
  type FireRow,
  type FireStore,
} from "./fire-store.ts";
import { portBookOf } from "./ports.ts";

/** オーケストレーターが渡すもの。差し替えの口を引けるよう、env・enqueue などは呼ぶたびにオーケストレーターから引く */
type FireFlowHost = {
  env(): Env;
  enqueue(record: FireAttemptRecord | FireAgainRecord): void;
  fires(): FireStore;
  accountRest(): AccountRestStore;
  runOwner(issue: number): string | null;
  /** 台帳でその回の起動をまだ待っているか */
  awaitingFire(request: FireRequest): boolean;
  /** 台帳の回に起動できた時刻を書く */
  fired(request: FireRequest, now: number): void;
  /** オーケストレーターの数える包み（起動の札を置く） */
  sql: SqlExec;
};

const busyUntil = (until: number, now: number): BeginFire => ({
  go: false,
  reason: "busy",
  retryAfterSeconds: Math.max(1, Math.ceil((until - now) / 1000)),
});

/** 別の受け手が起動しているか、待たせている間なら、その終わりまで待たせる答え */
const leaseWait = (row: FireRow | null, now: number): BeginFire | null => {
  const until = row?.lease_until ?? null;
  return until === null || until <= now ? null : busyUntil(until, now);
};

/** waitPort: 上限の待ちになるとき、待たせた口として残す名前（1 つに決まらなければ null） */
type NextPort<P extends PortPick | null> = { pick: P; waitPort: string | null };

/**
 * 起動を始めてよいかの決め方と、`/fire` を呼んだ結果の受け方（オーケストレーターの beginFire・fireResult のトランザクションの中身）。
 * トランザクションは張らない（呼ぶ側のオーケストレーターの RPC の口が張る）
 */
export class FireFlow {
  private readonly host: FireFlowHost;

  constructor(host: FireFlowHost) {
    this.host = host;
  }

  private get fires(): FireStore {
    return this.host.fires();
  }

  /** launch: 起動するなら、起動の文に入れる札（呼ぶたびに作り直す） */
  begin(request: FireRequest, now: number, launch: { token: string; hash: string }): BeginFire {
    const row = this.fires.loadFire(request);
    if (row?.status === "fired" || row?.status === "failed")
      return { go: false, reason: row.status };
    if (!this.host.awaitingFire(request)) {
      // その回をもう待っていない依頼は終わり。口ごとの失敗も、もう要らない
      this.fires.clearPortTries(request);
      return { go: false, reason: "stale" };
    }
    // 起動を待つ長さの上限を過ぎていれば、呼ばずにあきらめて人の番にする（アラームより先に依頼が届いたとき）
    if (row && fireWaitedTooLong(row.started_at ?? row.updated_at, now)) {
      this.fires.giveUpFire(request, row.failures, now);
      return { go: false, reason: "failed" };
    }
    return leaseWait(row, now) ?? this.pickAndHold(request, row, now, launch);
  }

  /** 回の持ち主の口の並びか、既定の口の並び */
  private candidatesOf(request: FireRequest): string[] {
    return candidatePorts(
      this.host.runOwner(request.issue),
      request.job,
      portBookOf(this.host.env()),
    );
  }

  /** 試す順に、使い切っていない・上限（429）で待っていない・休んでいない口を選ぶ */
  private choosePort(
    request: FireRequest,
    candidates: readonly string[],
    now: number,
  ): NextPort<PortPick> {
    const spent = this.fires.spentPorts(request);
    const pick = pickPort(
      this.fires.byRoom(candidates, request, now),
      spent,
      this.fires.limitedPorts(now),
      this.host.accountRest().restingPorts(candidates, now),
    );
    return { pick, waitPort: fireWaitPort(candidates, spent) };
  }

  /**
   * 休みを再開した後に、その人の待たせている依頼のうち、早まるものだけをキューに送り直す（遅らせたキューの依頼は早められない）。
   * 遅らせた元の依頼が後から届いても、始めたか終えた後なので、`/fire` は 1 回だけ
   */
  sendAgain(owner: string, now: number): void {
    const own = this.fires
      .waitingFires(now)
      .filter(({ request: r }) => this.host.runOwner(r.issue)?.toLowerCase() === owner);
    for (const { request, until } of own) {
      if (!this.host.awaitingFire(request) || !this.sooner(request, until, now)) continue;
      this.fires.releaseFire(request);
      this.host.enqueue({ kind: "fire-again", request, at: now });
    }
  }

  /**
   * 今なら、待たせた終わり（until）より早く起動できるか。待ちの印は、上限（429）と休みで同じなので、口を選び直して見分ける
   * （上限で待つ口は、選び直しても待ちのまま）
   */
  private sooner(request: FireRequest, until: number, now: number): boolean {
    const { pick } = this.choosePort(request, this.candidatesOf(request), now);
    return pick.kind === "go" || (pick.kind === "wait" && pick.until < until);
  }

  private pickAndHold(
    request: FireRequest,
    row: FireRow | null,
    now: number,
    launch: { token: string; hash: string },
  ): BeginFire {
    // 起動の口が 1 つも無ければ、呼ばずにあきらめて人の番にする
    const candidates = this.candidatesOf(request);
    if (candidates.length === 0) return this.noRoutine(request, row, now);
    // どの口も待っていれば、いちばん早く空く時刻まで待たせる（ほかの人の口の起動は進む）。
    // どれも使い切っていれば（設定が変わって口が減ったときなど）、呼ばずにあきらめて人の番にする
    const { pick, waitPort } = this.choosePort(request, candidates, now);
    if (pick.kind === "none") {
      this.fires.giveUpFire(request, row?.failures ?? 0, now);
      return { go: false, reason: "failed" };
    }
    if (pick.kind === "wait") {
      this.fires.holdFire(request, pick.until, now, { port: waitPort });
      return busyUntil(pick.until, now);
    }
    const port = pick.port;
    this.fires.holdFire(request, now + FIRE_LEASE_MS, now);
    this.fires.countCall(port, request.job, now);
    // /fire を呼ぶ前に、結果の分からない試みとして残す（結果を渡す前に受け手が落ちても、起動を数えられる）
    const attemptId = crypto.randomUUID();
    this.host.enqueue({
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
    issueLaunch(this.host.sql, request, launch.hash, now);
    return { go: true, attemptId, port, claimToken: launch.token };
  }

  private noRoutine(request: FireRequest, row: FireRow | null, now: number): BeginFire {
    this.fires.holdFire(request, now, now);
    this.host.enqueue({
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
    this.fires.giveUpFire(request, row?.failures ?? 0, now);
    return { go: false, reason: "failed" };
  }

  result(request: FireRequest, result: FireResult, now: number): FireOutcome {
    this.recordAttempt(request, result);
    this.notePort(request, result, now);
    const row = this.fires.loadFire(request);
    if (row?.status !== "pending") return { gaveUp: false, delaySeconds: null };
    if (result.kind === "fired") {
      this.fires.updateFire({
        request,
        status: "fired",
        failures: row.failures,
        now,
        sessionId: result.sessionId,
        sessionUrl: result.sessionUrl,
        firedAt: result.calledAt,
      });
      // 取るまでの期限は、起動できた時刻から数える（回の行に起動した時刻を書く）
      this.host.fired(request, now);
      return { gaveUp: false, delaySeconds: null };
    }
    return this.retryOrGiveUp(request, result, row, now);
  }

  private recordAttempt(request: FireRequest, result: FireResult): void {
    this.host.enqueue({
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
  }

  private notePort(request: FireRequest, result: FireResult, now: number): void {
    // 起動の上限（429）は、口ごとに覚える（同じ口のほかの依頼も、その間は呼ばずに待たせる）
    if (result.port !== undefined) {
      if (result.kind === "rate-limited") {
        this.fires.limitPort(result.port, now + result.delaySeconds * 1000);
      } else if (result.kind === "fired") {
        // 回を起動した口を残す（取る知らせが来ない回が同じアカウントで続いたら、そのアカウントを休ませる）
        this.host.accountRest().recordRunPort(request, result.port, now);
        this.fires.firedOnPort(result.port, now);
      }
    }
  }

  /** 結果を受けた後に次に試す口。口の名前を添えない古い受け手の結果では、選ばない（同じ依頼をそのままやり直す） */
  private nextTry(
    request: FireRequest,
    port: string | null,
    now: number,
  ): NextPort<PortPick | null> {
    if (port === null) return { pick: null, waitPort: null };
    return this.choosePort(request, this.candidatesOf(request), now);
  }

  private retryOrGiveUp(
    request: FireRequest,
    result: Exclude<FireResult, { kind: "fired" }>,
    row: FireRow,
    now: number,
  ): FireOutcome {
    const failures = result.kind === "error" ? row.failures + 1 : row.failures;
    const since = row.started_at ?? row.updated_at;
    // 口の名前を添えない古い受け手の結果は、依頼ごとに数える
    const port = result.port ?? null;
    const portFailures =
      result.kind === "error" && port !== null
        ? this.fires.failPort(request, port, result.retryable)
        : failures;
    // その口を使い切った・待たせたことを書いた後に選ぶ
    const { pick, waitPort } = this.nextTry(request, port, now);
    const delay = fireRetryDelay(result, pick, port, portFailures, now);
    if (delay === null || fireWaitedTooLong(since, now)) {
      this.fires.giveUpFire(request, failures, now);
      return { gaveUp: true, delaySeconds: null };
    }
    const delaySeconds = delay;
    // 上限で待たせるのは、どの口も上限で待っている（次の口が無い）か、口を知らない結果の 429 のとき。
    // 同じ口でのやり直し（5xx の間を空ける）・すぐ次の口に移るときは、上限の待ちではない
    const rateLimited = pick === null ? result.kind === "rate-limited" : pick.kind === "wait";
    this.fires.delayFire(request, {
      until: now + delaySeconds * 1000,
      failures,
      now,
      rateLimited,
      waitPort: rateLimited ? waitPort : null,
    });
    return { gaveUp: false, delaySeconds };
  }
}
