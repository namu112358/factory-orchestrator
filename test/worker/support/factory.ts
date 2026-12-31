/**
 * 壊す試験の台（部品をまたいで、端から端まで流す）。外へは出ない。
 *
 * - 受け口（`handleGithub`・`handleSignal`）・`/claim`・`/done`・毎時の Cron（渡し直しと突き合わせ）を、本物の関数のまま呼ぶ。
 * - オーケストレーターは、試験ごとに別の名前の Durable Object にし、受け口などが使う `DIRECTOR` をそこに向ける。
 * - オーケストレーターが「すること」を送る口（`dispatch`）を差し替え、本物のキューの代わりに、ここの箱（fireQueue・syncQueue）に入れる。
 *   箱の中身は、`pump()` で本物の受け手（`handleFireBatch`・`handleGithubSyncBatch`）に渡す。受け直し（retry）は、
 *   遅らせる秒数の後に、もう一度渡す。
 * - 外は、偽の `/fire`（FakeFire）と偽の GitHub（FakeGithub）だけ。
 * - 時刻は、Vitest の偽の時計（`vi.setSystemTime`）を進める。Worker の `Date.now()` もオーケストレーターの `now()` も同じ時計を読む。
 *   アラームは、`advance()` が、掛かっている時刻が来た順に `runDurableObjectAlarm` で鳴らす。本物の待ちは入れない。
 *   偽の時計は、手元の workerd が自分でアラームを鳴らさないよう、遠い先の時刻にする（T0）。
 */
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";

import type { Delivery, FireOutcome, FireResult } from "../../../src/director/contract.ts";
import type { Director } from "../../../src/director/director.ts";
import { type AssignRequest, assignRequestOf } from "../../../src/dispatch/core/assign.ts";
import {
  type FireRequest,
  type LabelSync,
  type ReadyRequest,
  readyRequestOf,
  type CommentRequest,
} from "../../../src/dispatch/core/dispatch.ts";
import {
  type UpdateBranchRequest,
  updateBranchRequestOf,
} from "../../../src/dispatch/core/update-branch.ts";
import { FIRE_QUEUE_NAME, GITHUB_SYNC_QUEUE_NAME } from "../../../src/dispatch/dispatch.ts";
import { handleFireBatch } from "../../../src/dispatch/fire.ts";
import { handleGithubSyncBatch } from "../../../src/dispatch/github-sync.ts";
import { handleClaim, handleDone } from "../../../src/dispatch/routine.ts";
import { promiseOf } from "../../../src/flow/core/promise.ts";
import { AI_DEADLINE_MS } from "../../../src/flow/core/rules.ts";
import type { SplitRequest } from "../../../src/flow/core/split.ts";
import type { Action } from "../../../src/flow/core/types.ts";
import type { ApprovalCheckRequest } from "../../../src/github/core/approval-check.ts";
import type { EvidenceCheckRequest } from "../../../src/github/core/evidence-check.ts";
import type { MainCiRequest } from "../../../src/github/core/main-ci-request.ts";
import type {
  ParentIssueRequest,
  ParentReopenRequest,
} from "../../../src/github/core/parent-issue.ts";
import type { ProposalCheckRequest } from "../../../src/ingest/core/proposal-request.ts";
import { forwardPendingSafely } from "../../../src/ingest/forward.ts";
import { handleGithub, handleSignal } from "../../../src/ingest/ingest.ts";
import {
  recordReconcile,
  runReconcile,
  type ReconcileResult,
} from "../../../src/reconcile/reconcile.ts";
import { handleOtlpLogs, type OtlpEnv } from "../../../src/telemetry/otlp.ts";
import { FakeFire } from "./fake-fire.ts";
import { FAKE_REPOSITORY, FakeGithub } from "./fake-github.ts";

export const MIN = 60_000;
const OTLP_KEY = "test-otlp-key";
export const HOUR = 60 * MIN;
/** workerd が本物の時計でアラームを鳴らさない、遠い先にする */
export const T0 = Date.UTC(2031, 0, 6, 9, 5);

export type Mode = "live" | "shadow" | "paused";
type Queued<T> = { id: string; body: T; notBefore: number; attempts: number };
type Patchable = {
  env: Env;
  dispatch: (actions: Action[]) => Promise<void>;
  githubFetch: typeof fetch;
};

/** 試験の値 */
export const PLAN_COALESCE_MS = 2_000;

const encoder = new TextEncoder();
let seq = 0;

export async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const iso = (t: number) => new Date(t).toISOString();

/** 題・本文は入れない */
export const issueLabel = (
  issue: number,
  label: string,
  at: number,
  action: "labeled" | "unlabeled" = "labeled",
  others: string[] = [],
) => ({
  event: "issues",
  payload: {
    action,
    issue: {
      number: issue,
      updated_at: iso(at),
      labels: (action === "labeled" ? [label, ...others] : others).map((name) => ({ name })),
      // 回の持ち主の決め方の最後の手。試験の Issue は、みな同じ人が作る
      user: { login: "someone" },
    },
    label: { name: label },
    sender: { login: "someone" },
  },
});

/** Webhook の pull_request の head.repo・base.repo */
export const pullRepos = (fork = false) => ({
  headRepo: { id: fork ? 2 : 1, full_name: fork ? "stranger/repo" : FAKE_REPOSITORY },
  base: { ref: "main", repo: { id: 1, full_name: FAKE_REPOSITORY } },
});

/** ブランチは `claude/issue-<番号>` */
export const pullRequest = (
  issue: number,
  pr: number,
  at: number,
  kind: "opened" | "merged" | "closed",
  fork = false,
) => {
  const { headRepo, base } = pullRepos(fork);
  return {
    event: "pull_request",
    payload: {
      action: kind === "opened" ? "opened" : "closed",
      pull_request: {
        number: pr,
        created_at: iso(at),
        updated_at: iso(at),
        closed_at: kind === "opened" ? null : iso(at),
        merged: kind === "merged",
        merged_at: kind === "merged" ? iso(at) : null,
        head: { ref: `claude/issue-${issue}`, sha: `sha-${pr}`, repo: headRepo },
        base,
      },
      sender: { login: "someone" },
    },
  };
};

/** 本物で見た、D1 の 1 日の書き込みの上限に当たったときの誤り */
export const D1_WRITE_LIMIT_ERROR =
  "D1_ERROR: Your account has exceeded D1's free tier daily row write limit（試験）";

/**
 * 上限に当たった本物と同じく、読むのは通る。SELECT・WITH で始まる文の読みは通し、ほかの文の実行と batch は誤りを投げる
 */
export function writeFailingD1(db: D1Database, message = D1_WRITE_LIMIT_ERROR): D1Database {
  const fail = () => Promise.reject(new Error(message));
  const reads = (sql: string) => /^\s*(SELECT|WITH)\b/iu.test(sql);
  const wrap = (sql: string, statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get: (target, key) => {
        if (key === "bind") {
          return (...values: unknown[]) => wrap(sql, target.bind(...values));
        }
        if (!reads(sql) && (key === "run" || key === "all" || key === "first" || key === "raw")) {
          return fail;
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return {
    prepare: (sql: string) => wrap(sql, db.prepare(sql)),
    batch: fail,
    exec: fail,
  } as unknown as D1Database;
}

/** リファインメントの回が返す見立て（作り物）。無い `/done` は受けられないので、整え終えた終わり方の `done` が足す */
export const ASSESSED = {
  risk: "risk:minor",
  effort: "effort:low",
  priority: "priority:p2",
} as const;

export class Factory {
  mode: Mode;
  readonly fire = new FakeFire("ok");
  /** 無い URL には fire が答える */
  readonly fireByUrl = new Map<string, FakeFire>();
  readonly github = new FakeGithub();
  readonly fireQueue: Queued<FireRequest>[] = [];
  readonly syncQueue: Queued<LabelSync>[] = [];
  /**
   * 本物では syncQueue と同じキュー。突き合わせが積む土台の CI の Issue の頼みと、受け口・突き合わせが積む親の Issue の
   * 確かめも、ここに入る
   */
  readonly statusQueue: Queued<
    | CommentRequest
    | UpdateBranchRequest
    | AssignRequest
    | MainCiRequest
    | ParentIssueRequest
    | ParentReopenRequest
    | SplitRequest
    | EvidenceCheckRequest
    | ApprovalCheckRequest
    | ProposalCheckRequest
  >[] = [];
  /** 本物では syncQueue と同じキュー（受け手も同じ handleGithubSyncBatch） */
  readonly readyQueue: Queued<ReadyRequest>[] = [];
  /** 送れたものだけ */
  readonly dispatchSizes: number[] = [];
  /** オーケストレーターから D1 に書けない（batch が例外を投げる） */
  directorDbDown = false;
  /** オーケストレーターからキューに送れない（送る口が例外を投げる） */
  queueDown = false;
  /** 受け口・Cron からオーケストレーターに届かない（オーケストレーターの呼び出しが例外を投げる） */
  directorDown = false;
  /** 置いた回数だけ、担当者を書き終えた知らせ（assignSettled）がオーケストレーターに届かない */
  failAssignSettled = 0;
  /** 受け口・Cron から D1 に書けない（書く文が例外を投げる。読むのは通る） */
  workerDbDown = false;
  /** D1 に書けないときの誤りの文（既定は、1 日の書き込みの上限） */
  d1Error = D1_WRITE_LIMIT_ERROR;
  /** 積んだ、Issue のラベル付けの頼み */
  readonly labelRequests: unknown[] = [];
  /** 受け口・Cron がオーケストレーターに渡した出来事（オーケストレーターに届いたものだけ） */
  readonly received: Delivery[] = [];
  /** 起動の受け手が、/fire を呼んだ後、結果をオーケストレーターに渡す前に落ちる回数 */
  crashAfterFire = 0;
  /**
   * 受け口・受け手・突き合わせ・オーケストレーターの env に足す値。無くした設定 GITHUB_WRITE_LOGIN を、人と同じアカウントの login にして置いても、
   * 結果が変わらないことを確かめる
   */
  extraVars: Record<string, string> = {};
  /** 省くと受け口の既定。時間切れの試験で短くする */
  permissionTimeoutMs: number | undefined = undefined;
  stub: DurableObjectStub<Director>;
  private readonly name: string;

  private constructor(mode: Mode) {
    this.mode = mode;
    this.name = `chaos-${++seq}-${crypto.randomUUID()}`;
    this.stub = env.DIRECTOR.getByName(this.name);
  }

  /** 時計は T0 にする */
  static async create(mode: Mode = "live"): Promise<Factory> {
    vi.setSystemTime(T0);
    const f = new Factory(mode);
    await f.attach();
    return f;
  }

  /** オーケストレーターを作り直した後も、これで当て直す */
  async attach(): Promise<void> {
    await runInDurableObject(this.stub, (instance: Director) => {
      const target = instance as unknown as Patchable;
      Object.defineProperty(target, "env", {
        configurable: true,
        get: () => this.directorEnv(),
      });
      target.githubFetch = this.github.fetch;
      target.dispatch = (actions) =>
        promiseOf(() => {
          if (this.queueDown) throw new Error("キューに送れない（試験）");
          this.dispatchSizes.push(actions.length);
          for (const a of actions) {
            const common = { id: `msg-${++seq}`, notBefore: Date.now(), attempts: 1 };
            if (a.type === "fire")
              this.fireQueue.push({ ...common, body: { issue: a.issue, run: a.run, job: a.job } });
            else if (a.type === "ready")
              this.readyQueue.push({
                ...common,
                body: readyRequestOf(a),
              });
            else if (a.type === "update-branch")
              this.statusQueue.push({
                ...common,
                body: updateBranchRequestOf(a),
              });
            else if (a.type === "assign")
              this.statusQueue.push({ ...common, body: assignRequestOf(a) });
            else if (a.type === "comment")
              this.statusQueue.push({
                ...common,
                body: { kind: "comment", issue: a.issue, run: a.run, body: a.body },
              });
            else
              this.syncQueue.push({
                ...common,
                body: { issue: a.issue, add: a.add, remove: a.remove, seq: a.seq ?? 0 },
              });
          }
        });
    });
  }

  /**
   * 落とすときに workerd が「uncaught exception ... outputGateBroken」をログに出すが、落とした印で、試験の失敗ではない。
   */
  async restart(): Promise<void> {
    await runInDurableObject(this.stub, (_instance, state) => {
      state.abort("試験で落とす");
    }).catch(() => undefined);
    this.stub = env.DIRECTOR.getByName(this.name);
    await this.attach();
  }

  /** DIRECTOR はこの試験のオーケストレーターに向ける */
  workerEnv(): Env & { GITHUB_READ_TOKEN: string } {
    const down = new Proxy(
      {},
      {
        get: () => () => Promise.reject(new Error("オーケストレーターに届かない（試験）")),
      },
    );
    // 渡せたものだけ控える
    const stub = this.stub;
    const watched = new Proxy(stub, {
      get: (target, key) => {
        if (key === "assignSettled" && this.failAssignSettled > 0) {
          this.failAssignSettled--;
          return () => Promise.reject(new Error("オーケストレーターに届かない（試験）"));
        }
        if (key === "receive") {
          return async (delivery: Delivery) => {
            const result = await target.receive(delivery);
            this.received.push(delivery);
            return result;
          };
        }
        return Reflect.get(target, key);
      },
    });
    const director = {
      getByName: () => (this.directorDown ? down : watched),
    } as unknown as Env["DIRECTOR"];
    const syncQueue = {
      sendBatch: (
        messages: Iterable<
          MessageSendRequest<
            | MainCiRequest
            | ParentIssueRequest
            | ParentReopenRequest
            | SplitRequest
            | EvidenceCheckRequest
            | ApprovalCheckRequest
            | ProposalCheckRequest
          >
        >,
      ) =>
        promiseOf(() => {
          if (this.queueDown) throw new Error("キューに送れない（試験）");
          for (const m of messages) {
            this.statusQueue.push({
              id: `msg-${++seq}`,
              notBefore: Date.now() + (m.delaySeconds ?? 0) * 1000,
              attempts: 1,
              body: m.body,
            });
          }
        }),
    } as unknown as Env["GITHUB_SYNC_QUEUE"];
    return {
      ...env,
      DIRECTOR_MODE: this.mode,
      DIRECTOR: director,
      GITHUB_SYNC_QUEUE: syncQueue,
      ISSUE_LABEL_QUEUE: {
        send: (body: unknown) => {
          this.labelRequests.push(body);
          return Promise.resolve();
        },
      } as unknown as Env["ISSUE_LABEL_QUEUE"],
      DB: this.workerDbDown ? writeFailingD1(env.DB, this.d1Error) : env.DB,
      GITHUB_READ_TOKEN: "test-read-token",
      ...this.engineVars(),
      ...this.extraVars,
    } as Env & { GITHUB_READ_TOKEN: string };
  }

  private directorEnv(): Env {
    const db = this.directorDbDown ? writeFailingD1(env.DB, this.d1Error) : env.DB;
    return {
      ...env,
      DIRECTOR_MODE: this.mode,
      DB: db,
      ...this.engineVars(),
      ...this.extraVars,
    } as Env;
  }

  private engineVars(): Record<string, string> {
    return {
      PLAN_COALESCE_MS: String(PLAN_COALESCE_MS),
      GITHUB_READ_TOKEN: "test-read-token",
      GITHUB_REPOSITORY: FAKE_REPOSITORY,
    };
  }

  // ---- 時刻 ----

  get now(): number {
    return Date.now();
  }

  alarmAt(): Promise<number | null> {
    return runInDurableObject(this.stub, (_i, state) => state.storage.getAlarm());
  }

  /** 途中で掛かっているアラームは、その時刻に鳴らす */
  async advanceTo(target: number): Promise<number> {
    let rang = 0;
    for (let i = 0; i < 10_000; i++) {
      const alarm = await this.alarmAt();
      if (alarm === null || alarm > target) break;
      vi.setSystemTime(Math.max(alarm, Date.now()));
      await runDurableObjectAlarm(this.stub);
      rang++;
    }
    vi.setSystemTime(Math.max(target, Date.now()));
    return rang;
  }

  advance(ms: number): Promise<number> {
    return this.advanceTo(Date.now() + ms);
  }

  /**
   * AI の番の期限の半分ごとに、回ごとのフックの生存の知らせを届ける。AI の番の期限より長く待つ場面で、作業中の回を
   * 期限切れにしないため
   */
  async advanceWorking(target: number, working: readonly [issue: number, run: number][]) {
    while (Date.now() < target) {
      await this.advanceTo(Math.min(target, Date.now() + AI_DEADLINE_MS / 2));
      for (const [issue, run] of working) await this.heartbeat(issue, run, `session-${issue}`);
    }
  }

  // ---- 外から届くもの ----

  /** 配送の ID を省くと新しい ID にする */
  async webhook(
    w: { event: string; payload: unknown },
    delivery = `delivery-${++seq}`,
  ): Promise<{ status: number; body: Record<string, unknown>; delivery: string }> {
    const body = JSON.stringify(w.payload);
    const request = new Request("https://worker.example/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": w.event,
        "x-github-delivery": delivery,
        "x-hub-signature-256": await sign(env.GITHUB_WEBHOOK_SECRET, body),
      },
      body,
    });
    const response = await handleGithub(
      request,
      this.workerEnv(),
      this.github.fetch,
      this.permissionTimeoutMs,
    );
    return { status: response.status, body: await response.json(), delivery };
  }

  /** Issue と回の属性は付けない（Routine と同じ） */
  async toolResult(sessionId: string, name = "tool_result"): Promise<number> {
    const str = (key: string, v: string) => ({ key, value: { stringValue: v } });
    const body = {
      resourceLogs: [
        {
          resource: { attributes: [str("service.name", "claude-code")] },
          scopeLogs: [
            {
              scope: { name: "com.anthropic.claude_code.events" },
              logRecords: [
                {
                  timeUnixNano: `${Date.now()}000000`,
                  body: { stringValue: `claude_code.${name}` },
                  attributes: [
                    str("event.name", name),
                    str("session.id", sessionId),
                    { key: "event.sequence", value: { intValue: String(++seq) } },
                    str("tool_name", "Bash"),
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const request = new Request("https://worker.example/otlp/v1/logs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${OTLP_KEY}` },
      body: JSON.stringify(body),
    });
    const otlpEnv: OtlpEnv = { ...this.workerEnv(), OTLP_KEY };
    return (await handleOtlpLogs(request, otlpEnv)).status;
  }

  /** フックの生存の知らせ（PostToolUse）。issue・round を null にすると付けない */
  async heartbeat(issue: number | null, round: number | null, sessionId: string): Promise<number> {
    return (await this.sendAlive(issue, round, sessionId)).status;
  }

  async sendAlive(
    issue: number | null,
    round: number | null,
    sessionId: string,
  ): Promise<{ status: number; body: unknown }> {
    const request = new Request("https://worker.example/signal", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.SIGNAL_KEY}` },
      body: JSON.stringify({
        kind: "alive",
        session_id: sessionId,
        hook: "PostToolUse",
        tool: "Bash",
        at: iso(Date.now()),
        ...(issue === null ? {} : { issue }),
        ...(round === null ? {} : { round }),
      }),
    });
    const response = await handleSignal(request, this.workerEnv());
    return { status: response.status, body: await response.json() };
  }

  async claim(
    issue: number,
    run: number,
    sessionId?: string,
  ): Promise<{ claimed: boolean; token?: string; job?: string }> {
    const request = new Request("https://worker.example/claim", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.ROUTINE_CLAIM_KEY}`,
      },
      body: JSON.stringify({ issue, run, ...(sessionId ? { session_id: sessionId } : {}) }),
    });
    const response = await handleClaim(request, this.workerEnv());
    return response.json();
  }

  /** 合言葉は /claim が返したもの。extra は本文に足す任意の項目（comment_id など） */
  async done(
    issue: number,
    run: number,
    outcome: string,
    token: string,
    extra: Record<string, unknown> = {},
  ): Promise<number> {
    const request = new Request("https://worker.example/done", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        issue,
        run,
        outcome,
        ...(outcome.startsWith("refined") ? ASSESSED : {}),
        ...extra,
      }),
    });
    const deps = { fetch: this.github.fetch, now: () => Date.now() };
    return (await handleDone(request, this.workerEnv(), deps)).status;
  }

  /** src/index.ts の scheduled と同じ順: 渡し直し → 突き合わせ → 記録 */
  async cron(): Promise<ReconcileResult> {
    const scheduledTime = Date.now();
    const workerEnv = this.workerEnv();
    const forward = await forwardPendingSafely(workerEnv);
    const result = await runReconcile(workerEnv, this.github.fetch);
    try {
      await recordReconcile(workerEnv, scheduledTime, scheduledTime, result, forward);
    } catch (error) {
      // D1 に書けなくても、突き合わせは済んでいる（src/index.ts と同じく記録は落とす）
      console.error("突き合わせの記録を D1 に書けませんでした", error);
    }
    return result;
  }

  // ---- キュー ----

  /** キューが同じ依頼を 2 回届ける */
  duplicateFire(index = 0): void {
    const m = this.fireQueue[index];
    if (!m) throw new Error("起動の依頼がありません");
    this.fireQueue.push({ ...m, id: `msg-${++seq}` });
  }

  /** 1 つの batch ずつ渡す。受け直しは遅らせて箱に戻す */
  async pump(): Promise<number> {
    let delivered = 0;
    for (let i = 0; i < 1000; i++) {
      const fires = this.takeDue(this.fireQueue);
      const syncs = this.takeDue(this.syncQueue);
      const readies = this.takeDue(this.readyQueue);
      const statuses = this.takeDue(this.statusQueue);
      if (fires.length + syncs.length + readies.length + statuses.length === 0) return delivered;
      delivered += fires.length + syncs.length + readies.length + statuses.length;
      await this.deliverSync(statuses, this.statusQueue);
      if (fires.length > 0) {
        await this.deliver(FIRE_QUEUE_NAME, fires, this.fireQueue, (batch) =>
          handleFireBatch(batch, this.workerEnv(), {
            fetch: this.fireFetch,
            director: this.fireDirector(),
          }),
        );
      }
      await this.deliverSync(syncs, this.syncQueue);
      await this.deliverSync(readies, this.readyQueue);
    }
    throw new Error("キューが空になりません");
  }

  private readonly fireFetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    return (this.fireByUrl.get(request.url) ?? this.fire).handle(request);
  };

  /** crashAfterFire の間は、結果を渡す前に落ちる（/fire は呼んだ後） */
  private fireDirector() {
    return {
      beginFire: (r: FireRequest) => this.stub.beginFire(r),
      dropFire: (r: FireRequest) => this.stub.dropFire(r),
      fireResult: (r: FireRequest, result: FireResult): Promise<FireOutcome> =>
        promiseOf(() => {
          if (this.crashAfterFire > 0) {
            this.crashAfterFire--;
            throw new Error("結果を渡す前に落ちた（試験）");
          }
          return this.stub.fireResult(r, result);
        }),
    };
  }

  private takeDue<T>(queue: Queued<T>[]): Queued<T>[] {
    const now = Date.now();
    const due = queue.filter((m) => m.notBefore <= now);
    for (const m of due) queue.splice(queue.indexOf(m), 1);
    return due;
  }

  /** 本物では 1 つのキューなので、どの箱も同じ受け手に渡す */
  private async deliverSync<T>(items: Queued<T>[], queue: Queued<T>[]): Promise<void> {
    if (items.length === 0) return;
    await this.deliver(GITHUB_SYNC_QUEUE_NAME, items, queue, (batch) =>
      handleGithubSyncBatch(batch, this.workerEnv(), {
        fetch: this.github.fetch,
        director: this.stub,
      }),
    );
  }

  private async deliver<T>(
    name: string,
    items: Queued<T>[],
    queue: Queued<T>[],
    handle: (batch: MessageBatch<unknown>) => Promise<void>,
  ): Promise<void> {
    const batch = createMessageBatch(
      name,
      items.map((m) => ({ id: m.id, timestamp: new Date(), body: m.body, attempts: m.attempts })),
    );
    // getQueueResult は遅らせる秒数を返さないので、retry に渡した値をここで控える
    const delays = new Map<string, number | undefined>();
    for (const message of batch.messages) {
      const retry = message.retry.bind(message);
      Object.defineProperty(message, "retry", {
        value: (options?: QueueRetryOptions) => {
          delays.set(message.id, options?.delaySeconds);
          retry(options);
        },
      });
    }
    const ctx = createExecutionContext();
    await handle(batch);
    const result = await getQueueResult(batch, ctx);
    for (const r of result.retryMessages) {
      const m = items.find((i) => i.id === r.msgId);
      if (!m) continue;
      const delay = delays.get(r.msgId) ?? 0;
      queue.push({ ...m, notBefore: Date.now() + delay * 1000, attempts: m.attempts + 1 });
    }
  }

  /**
   * 見直しをまとめる長さずつ時計を進め、アラームとキューを流す。外の番の期限など、遠い先の見直しまでは進めない
   */
  async settle(rounds = 20): Promise<number> {
    let n = 0;
    for (; n < rounds; n++) {
      const rang = await this.advance(PLAN_COALESCE_MS);
      const pumped = await this.pump();
      if (rang === 0 && pumped === 0) break;
    }
    return n;
  }

  // ---- 読む ----

  /** `GET /state` と同じ口 */
  async planOf(issue: number) {
    return (await this.stub.planSnapshot()).find((s) => s.issue === issue);
  }
}

export async function count(sql: string, ...binds: unknown[]): Promise<number> {
  const row = await env.DB.prepare(sql)
    .bind(...binds)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function rows<T = Record<string, unknown>>(
  sql: string,
  ...binds: unknown[]
): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results;
}

/** 集計は表の全部を数えるため、試験ごとに空にする */
export async function clearRecords(): Promise<void> {
  await env.DB.batch(
    [
      "tasks",
      "session_signals",
      "director_inbox",
      "director_actions",
      "director_stale_events",
      "turn_transitions",
      "reconcile_fixes",
      "reconcile_runs",
      "routine_fires",
      "routine_fire_attempts",
      "routine_claims",
      "routine_dones",
      "github_events",
      "github_writes",
      "pull_requests",
      "pr_revisions",
      "check_results",
      "reviews",
      "runs",
      "sessions",
      "otel_events",
      "plan_shadow",
      "comment_writes",
      "pull_people_writes",
      "local_findings",
      "local_checks",
      "local_activities",
      "local_ci_checks",
      "policy_proposals",
      "policy_approvals",
      "pull_outcomes",
      "session_pulls",
      "session_works",
      "pull_issues",
      "issue_label_runs",
      "pull_risk_runs",
      "review_thread_targets",
      "review_thread_judgments",
      "review_thread_reviews",
      "routine_asks",
      "issue_splits",
      "issue_split_children",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
}
