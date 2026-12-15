import { DurableObject } from "cloudflare:workers";

import { expire, nextAlarm } from "./core/deadline.ts";
import { admit } from "./core/gate.ts";
import { checkOrder } from "./core/order.ts";
import { sameState } from "./core/step.ts";
import { decide, initialState } from "./core/turn.ts";
import type { Action, IssueState, Step, Turn, TurnEvent } from "./core/types.ts";
import { sendActions } from "./dispatch.ts";

/** 指揮は 1 つだけ。受け口も `/state` も、この名前の指揮を使う */
export const DIRECTOR_NAME = "main";

/** 記録を D1 に書けなかったとき・アラームの処理が失敗したときに、次のアラームを掛ける間 */
export const RETRY_MS = 60_000;

/** 指揮に渡す出来事。deliveryId で重複を捨てる */
export type Delivery = { deliveryId: string; issue: number; event: TurnEvent };

/** 出来事を受けた答え。duplicate: 同じ配送の ID を前に受けた・accepted: 状態が変わった */
export type ReceiveResult = { duplicate: boolean; accepted: boolean };

/** 番の移り・することを D1 に書くまで、指揮の中に溜めておく記録 */
type OutboxRecord =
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
    }
  | {
      kind: "action";
      id: string;
      action: Action;
      reason: string;
      deliveryId: string | null;
      at: number;
      processedAt?: number;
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

type IssueRow = {
  issue: number;
  turn: Turn;
  deadline: number | null;
  expired: number;
  run: number;
  claimed: number;
  waiting_since: number | null;
};

/** 影かどうか。設定の値（`DIRECTOR_MODE`）が "live" のときだけ影でない。ほかの値・値が無いときは影 */
export function isShadow(mode: string | undefined): boolean {
  return mode !== "live";
}

const toState = (row: IssueRow): IssueState => ({
  issue: row.issue,
  turn: row.turn,
  deadline: row.deadline,
  expired: row.expired,
  run: row.run,
  claimed: row.claimed === 1,
  waitingSince: row.waiting_since,
});

/**
 * 指揮。Issue ごとの状態（番・期限・期限切れの回数・回の番号）を SQLite に持つ。
 * 判定は src/core/ の関数（decide・expire・admit・nextAlarm）を呼ぶだけで、ここには書かない。
 * 状態と「書くはずの記録」は 1 つのトランザクションで SQLite に入れ、その後で D1 に書く。
 * D1 に書けなかった記録は SQLite に残り、次の出来事かアラームで書き直す（D1 の側は id で重複を捨てる）。
 */
export class Director extends DurableObject<Env> {
  private flushing = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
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
    `);
  }

  /** 今の時刻。指揮が時計を読むのはここだけ（テストで差し替える） */
  protected now(): number {
    return Date.now();
  }

  /**
   * 出来事を受ける。同じ配送の ID は 2 回めを捨てる（状態もすることも変えない）。
   * Issue ごとの最後の時刻より古い出来事（core/order.ts）は、状態を変えずに記録（director_stale_events）だけ残す。
   * 番を決めた後、関門を回し、いちばん近い期限にアラームを掛け直す。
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
      // 順に意味のある出来事は、Issue ごとの最後の時刻より古ければ、状態を変えずに記録だけ残す（core/order.ts）
      const lastAt = this.lastAt(delivery.issue);
      const order = checkOrder(lastAt, delivery.event);
      if (order.stale) {
        this.enqueue({
          kind: "stale",
          id: crypto.randomUUID(),
          issue: delivery.issue,
          eventType: delivery.event.type,
          eventAt: delivery.event.at,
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
      const step = decide(before, delivery.event);
      if (step.accepted) {
        this.apply(before, step, delivery.event.type, delivery.deliveryId, delivery.event.at, now);
      }
      this.runGate(now);
      return { duplicate: false, accepted: step.accepted };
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
    try {
      this.ctx.storage.transactionSync(() => {
        this.expireDue(now);
        this.runGate(now);
      });
      await this.flush();
    } catch (error) {
      failed = true;
      console.error("指揮のアラームの処理が失敗しました", error);
    } finally {
      await this.scheduleAlarm(now, failed);
    }
  }

  /** Issue ごとの状態（`GET /state` が返す）。番号の小さい順 */
  async snapshot(): Promise<IssueState[]> {
    return this.sql.exec<IssueRow>("SELECT * FROM issues ORDER BY issue").toArray().map(toState);
  }

  /** 影でないときに、することを送る口（中身は dispatch.ts。テストで差し替える） */
  protected async dispatch(actions: Action[]): Promise<void> {
    await sendActions(this.env, actions);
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
      `INSERT INTO issues (issue, turn, deadline, expired, run, claimed, waiting_since)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (issue) DO UPDATE SET
         turn = excluded.turn, deadline = excluded.deadline, expired = excluded.expired,
         run = excluded.run, claimed = excluded.claimed, waiting_since = excluded.waiting_since`,
      state.issue,
      state.turn,
      state.deadline,
      state.expired,
      state.run,
      state.claimed ? 1 : 0,
      state.waitingSince,
    );
  }

  private enqueue(record: OutboxRecord): void {
    this.sql.exec("INSERT INTO outbox (record) VALUES (?)", JSON.stringify(record));
  }

  /** 判定の答えを保存し、番か回の番号が変わったら移りを、することがあればそれを、記録に積む */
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
    if (before.turn !== after.turn || before.run !== after.run) {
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
      });
    }
    for (const action of step.actions) {
      this.enqueue({
        kind: "action",
        id: crypto.randomUUID(),
        action,
        reason,
        deliveryId,
        at,
        processedAt,
      });
    }
  }

  /** 関門。空きの数だけ、待ちの番の Issue を AI の番にする */
  private runGate(now: number): void {
    const states = this.loadActive();
    const admitted = admit(states, now);
    admitted.states.forEach((after, i) => {
      const before = states[i];
      if (sameState(before, after)) return;
      const actions = admitted.actions.filter((action) => action.issue === after.issue);
      this.apply(before, { state: after, actions, accepted: true }, "gate", null, now, now);
    });
  }

  private expireDue(now: number): void {
    for (const state of this.loadActive()) {
      if (state.deadline === null || state.deadline > now) continue;
      const step = expire(state, now);
      if (step.accepted) this.apply(state, step, "expire", null, now, now);
    }
  }

  private pendingCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox").one().n;
  }

  /** 積んだ記録を D1 に書く。影でなければ、することを先に送る口に渡す。書けた分だけ消す */
  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (;;) {
        const rows = this.sql
          .exec<{ seq: number; record: string }>(
            "SELECT seq, record FROM outbox ORDER BY seq LIMIT 50",
          )
          .toArray();
        if (rows.length === 0) return;
        const records = rows.map((row) => JSON.parse(row.record) as OutboxRecord);
        const shadow = isShadow(this.env.DIRECTOR_MODE);
        const actions = records.flatMap((r) => (r.kind === "action" ? [r.action] : []));
        if (!shadow && actions.length > 0) await this.dispatch(actions);
        await this.env.DB.batch(records.map((record) => this.statement(record, shadow)));
        this.sql.exec("DELETE FROM outbox WHERE seq <= ?", rows[rows.length - 1].seq);
      }
    } finally {
      this.flushing = false;
    }
  }

  /** 出来事を受けたときの書き込み。書けなくても出来事は受けたことにし、記録は残してアラームで書き直す */
  private async flushSafely(): Promise<void> {
    try {
      await this.flush();
    } catch (error) {
      console.error("指揮の記録を D1 に書けませんでした", error);
    }
  }

  private statement(record: OutboxRecord, shadow: boolean): D1PreparedStatement {
    if (record.kind === "stale") {
      return this.env.DB.prepare(
        `INSERT INTO director_stale_events (id, issue, event_type, event_at, last_at, delivery_id, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      ).bind(
        record.id,
        record.issue,
        record.eventType,
        record.eventAt,
        record.lastAt,
        record.deliveryId,
        record.at,
      );
    }
    if (record.kind === "transition") {
      return this.env.DB.prepare(
        `INSERT INTO turn_transitions
           (id, issue, from_turn, to_turn, reason, run, delivery_id, at, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      ).bind(
        record.id,
        record.issue,
        record.from,
        record.to,
        record.reason,
        record.run,
        record.deliveryId,
        record.at,
        record.processedAt ?? null,
      );
    }
    const a = record.action;
    return this.env.DB.prepare(
      `INSERT INTO director_actions
         (id, issue, type, run, job, label_add, label_remove, shadow, reason, delivery_id, at,
          processed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    ).bind(
      record.id,
      a.issue,
      a.type,
      a.type === "fire" ? a.run : null,
      a.type === "fire" ? a.job : null,
      a.type === "label" ? JSON.stringify(a.add) : null,
      a.type === "label" ? JSON.stringify(a.remove) : null,
      shadow ? 1 : 0,
      record.reason,
      record.deliveryId,
      record.at,
      record.processedAt ?? null,
    );
  }

  /**
   * アラームを、いちばん近い期限に掛け直す。期限も残った記録も無ければ外す。
   * 記録が残っているときは RETRY_MS 後より遅くしない。失敗の後は RETRY_MS 後に掛ける（期限が過ぎたままでも詰めて回さない）。
   */
  private async scheduleAlarm(now: number, failed: boolean): Promise<void> {
    const retry = now + RETRY_MS;
    let next = failed ? retry : nextAlarm(this.loadActive());
    if (this.pendingCount() > 0) next = next === null ? retry : Math.min(next, retry);
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }
}
