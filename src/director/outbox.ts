import { d1Take } from "../d1/core/d1-pace.ts";
import { type LimitDay, limitHitsOf } from "../d1/core/limit-hits.ts";
import { D1_DEAD_AFTER, errorMessage, isPermanentD1Error } from "../d1/core/retry.ts";
import { usageDay } from "../d1/core/sql-usage.ts";
import { isFineRecord, isThrottled, outboxAdmit } from "../d1/core/throttle.ts";
import type { D1Health } from "../d1/d1-health.ts";
import type { SqlExec } from "../d1/sql-meter.ts";
import { noteLimitHit, type ThrottleGate } from "../d1/throttle-gate.ts";
import { directorThrottleOf } from "../dispatch/ports.ts";
import type { LimitHit } from "../flow/core/issue-snapshot.ts";
import type { Action } from "../flow/core/types.ts";
import { type D1Status, isShadow } from "./contract.ts";
import type { OutboxRecord, RecordOf } from "./records.ts";
import { recordStatements } from "./statements.ts";

/** 送り待ちの数を、1 行ずつ数える上限（それより多ければ番号の幅で数える） */
const OUTBOX_COUNT_CAP = 50;

/** 1 回の flush で D1 に書く batch の数の上限（1 batch は 50 行。残りは次のアラームで続ける） */
export const FLUSH_MAX_BATCHES = 20;

/** 控えに入れる、上限に当たった日の数（新しい順。1 行の控えが増え続けないように切る。表の行は消さない） */
const LIMIT_HIT_DAYS = 30;

/** 送り待ちの「すること」を送る 1 区切りの行の数（キューの sendBatch は 1 回に 100 件まで） */
const DISPATCH_CHUNK = 50;

/** flush が D1 に書けなかった印（オーケストレーターの flushSafely は、ログを D1Health.note に任せる） */
export class D1WriteError extends Error {}

type OutboxRow = {
  seq: number;
  record: string;
  dispatched: number | null;
  failures: number | null;
};

/** 今日（UTC）溜めずに捨てた細かい記録の数（理由ごと） */
type OutboxDrops = { day: string; overLimit: number; throttled: number };

/** オーケストレーターが渡すもの。差し替えの口を引けるよう、env・dispatch などは呼ぶたびにオーケストレーターから引く */
type OutboxHost = {
  /** オーケストレーターの数える包み */
  sql: SqlExec;
  env(): Env;
  now(): number;
  /** オーケストレーターの SQLite のトランザクション */
  transaction<T>(fn: () => T): T;
  /** D1 の記録の表のリポジトリの列に入れる値 */
  repository(): string;
  throttle(): ThrottleGate;
  d1Health(): D1Health;
  /** 影でないときに、することを送る口 */
  dispatch(actions: Action[]): Promise<void>;
  /** まだキューに渡していない DM の知らせを渡す */
  sendPendingNotices(): Promise<void>;
};

export function initOutboxTable(sql: SqlExec): void {
  sql.exec(`
      CREATE TABLE IF NOT EXISTS outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        record TEXT NOT NULL
      );
    `);
}

// outbox.dispatched: 「すること」を送ったか（1: 送った・0: 送らない記録・NULL: まだ決めていない。前からある行は NULL。
// 送る口に渡しえない記録は、積むときに 0）。
// 送るのを D1 に書くのより先に、送り待ちの量に依らず済ませる（flush）
export function addOutboxColumns(
  sql: SqlExec,
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("outbox", "dispatched", "INTEGER");
  // outbox.failures: 送り待ちの先頭で、一時的でない誤りで D1 に書けなかった回数
  addColumn("outbox", "failures", "INTEGER");
  // まだ決めていない記録を、送り待ちの量に依らず引く（D1 に書けない間は送り待ちが溜まる）
  sql.exec("CREATE INDEX IF NOT EXISTS outbox_dispatched ON outbox (dispatched, seq)");
}

export function initOutboxSideTables(sql: SqlExec): void {
  sql.exec(`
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
    `);
}

/** outbox_drops の *_at: 上限ごとの、その日に最初に当たった時刻。捨てた数が 0 の日にも行を作る */
export function addDropColumns(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("outbox_drops", "over_limit_at", "INTEGER");
  addColumn("outbox_drops", "throttled_at", "INTEGER");
  addColumn("outbox_drops", "paced_at", "INTEGER");
}

/** 送り待ち（表 outbox・outbox_drops・outbox_dead）。積んだ記録を送り、D1 に書く */
export class Outbox {
  private readonly host: OutboxHost;
  private flushing = false;
  /** 直前の flush が、1 回に書く batch の上限で止めた（残りをオーケストレーターの DRAIN_MS 後に書く） */
  private drainingNow = false;
  /** 直前の flush が、1 時間に書く行の上限で止めた。次に書ける時刻（次の時間帯の始まり） */
  private pacedAt: number | null = null;
  /** 溜めずに捨てたことを、最後にログに出した日と理由（1 日 1 回だけ出す） */
  private dropLogged = new Set<string>();

  constructor(host: OutboxHost) {
    this.host = host;
  }

  private get sql(): SqlExec {
    return this.host.sql;
  }

  get draining(): boolean {
    return this.drainingNow;
  }

  get pacedUntil(): number | null {
    return this.pacedAt;
  }

  /**
   * 記録を送り待ちに積む。細かい記録（受け口が D1 に書けなかった記録）は、絞っている間と、送り待ちが上限
   * （DIRECTOR_OUTBOX_LIMIT）に達しているときは積まずに捨て、日ごとの数を数える。番を変える記録はいつも積む
   */
  enqueue(record: OutboxRecord): void {
    if (isFineRecord(record.kind)) {
      const now = this.host.now();
      const throttled = isThrottled(this.host.throttle().load(), now);
      const verdict = outboxAdmit(
        record.kind,
        throttled ? 0 : this.outboxSpan(),
        directorThrottleOf(this.host.env()).outboxLimit,
        throttled,
      );
      if (verdict !== "admit") {
        this.noteDrop(verdict, now);
        return;
      }
    }
    // 送る口に渡しえない記録は、積むときに送らない印（0）を付ける（後から印を書き直すと、1 件で 2 行多く書く）
    this.sql.exec(
      "INSERT INTO outbox (record, dispatched) VALUES (?, ?)",
      JSON.stringify(record),
      mayDispatch(record) ? null : 0,
    );
  }

  /**
   * 送り待ちの行の数の見積もり（番号の幅。主キーの両端の 2 行だけを読む。途中が抜けていれば数より大きい）。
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
      `INSERT INTO outbox_drops (day, over_limit, throttled, over_limit_at, throttled_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (day) DO UPDATE SET over_limit = over_limit + excluded.over_limit,
         throttled = throttled + excluded.throttled,
         over_limit_at = COALESCE(over_limit_at, excluded.over_limit_at),
         throttled_at = COALESCE(throttled_at, excluded.throttled_at)`,
      day,
      1 - throttled,
      throttled,
      throttled === 1 ? null : now,
      // 絞りに入ったときに書けなかった（か、列を足す前に入った）日も、入った時刻を残す
      throttled === 1 ? (this.host.throttle().load()?.since ?? now) : null,
    );
    const key = `${day}:${reason}`;
    if (this.dropLogged.has(key)) return;
    this.dropLogged = new Set([key, ...[...this.dropLogged].filter((k) => k.startsWith(day))]);
    console.warn(
      reason === "throttled"
        ? "書く量を絞っているので、D1 に書けなかった記録を溜めずに捨てます（今日の 1 件め）"
        : "送り待ちが上限に達したので、D1 に書けなかった記録を溜めずに捨てます（今日の 1 件め）",
      { day, outboxLimit: directorThrottleOf(this.host.env()).outboxLimit },
    );
  }

  private dropsOf(day: string): OutboxDrops {
    const row = this.sql
      .exec<{ over_limit: number; throttled: number }>(
        "SELECT over_limit, throttled FROM outbox_drops WHERE day = ?",
        day,
      )
      .toArray()[0];
    return { day, overLimit: row?.over_limit ?? 0, throttled: row?.throttled ?? 0 };
  }

  /** 新しい日の順 */
  limitHits(): LimitHit[] {
    return limitHitsOf(
      this.sql
        .exec<LimitDay>(
          `SELECT day, over_limit, throttled, over_limit_at, throttled_at, paced_at
           FROM outbox_drops ORDER BY day DESC LIMIT ?`,
          LIMIT_HIT_DAYS,
        )
        .toArray(),
    );
  }

  private deadCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox_dead").one().n;
  }

  /** 数えない（送り待ちの量に依らず 1 行だけ読む） */
  hasPending(): boolean {
    return this.sql.exec("SELECT 1 FROM outbox LIMIT 1").toArray().length > 0;
  }

  /** まだ「すること」を送ったか決めていない記録があるか（索引 outbox_dispatched で 1 行だけ読む） */
  private hasUndispatched(): boolean {
    return (
      this.sql.exec("SELECT 1 FROM outbox WHERE dispatched IS NULL LIMIT 1").toArray().length > 0
    );
  }

  /**
   * 送り待ちの数（`GET /state` と、間隔を置いたログだけで使う）。送り待ちを全部読まない:
   * OUTBOX_COUNT_CAP 行までは数え、それより多ければ、番号の幅（最後の番号 − 最初の番号 + 1。主キーの両端だけを読む）を使う。
   * 送り待ちは古い順に消すので、幅は数と同じ（途中が抜けていれば、幅は数より大きい見積もり）。
   * まだ決めていない数は、索引 outbox_dispatched でその行だけを読む
   */
  counts(): { pending: number; undispatched: number } {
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

  /** `GET /state` の `d1` */
  status(): D1Status {
    const health = this.host.d1Health();
    const row = health.row();
    const now = this.host.now();
    const counts = this.counts();
    return {
      failing: row?.failing === 1,
      since: row?.since ?? null,
      error: row?.error ?? null,
      ...counts,
      dead: this.deadCount(),
      ...health.pace(counts.pending, now),
      outboxLimit: directorThrottleOf(this.host.env()).outboxLimit,
      dropped: this.dropsOf(usageDay(now)),
    };
  }

  /**
   * 積んだ記録を送り、D1 に書く。2 段に分ける。
   * 1. まだ決めていない記録（dispatched が NULL。判定した時に影でなかった「すること」と、前からある行）を 50 行ずつ全部読み、
   *    今も影でないなら送る口に渡し、
   *    送ったものに dispatched = 1、ほかに 0 を付ける。D1 より先に、送り待ちの量に依らず送る
   *    （D1 に書けない間に記録が溜まっても、起動・ラベルの写し・Ready が待たされない）。
   * 2. 決めた記録を古い順に 50 件ずつ D1 に書き、書けた分だけ消す（影の印は dispatched が 1 でないもの）。
   *    1 回に書く batch は FLUSH_MAX_BATCHES まで。残りはオーケストレーターの DRAIN_MS 後のアラームで続ける。
   *    1 時間（時刻の時間帯）に書く行（文）の数は D1_WRITE_ROWS_PER_HOUR まで。超えるなら書かずに止め、次の時間帯の始まりに
   *    続ける（D1 が戻った後に、溜めた記録で戻った日の上限を使い切らない）。1 段めは止めない。
   * 送った「すること」は、D1 に書けなくても送り直さない（送る口に渡せたので）。送る口に渡せなければ例外を投げ、次に送り直す
   * （受け手が Issue・回・仕事で重複を捨てる。ラベルの写しは何度しても同じ）。
   * 読むのは、送り待ちの先頭の行と、まだ決めていない行だけ（索引 outbox_dispatched）。送り待ちが溜まっても、
   * 1 回に読む行の数は増えない。
   * countFailures: 何度書いても落ちる誤りのとき、先頭の記録の落ちた回数を数える（アラームのときだけ）。
   */
  async flush(o: { countFailures?: boolean } = {}): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    this.drainingNow = false;
    this.pacedAt = null;
    try {
      await this.host.sendPendingNotices();
      await this.writeAll(o);
    } finally {
      this.flushing = false;
    }
  }

  private async writeAll(o: { countFailures?: boolean }): Promise<void> {
    for (let batches = 0; ;) {
      await this.dispatchPending();
      const decided = this.decidedHead();
      if (decided.length === 0) {
        // 送っている間に積まれた記録があれば、もう 1 周する
        if (!this.hasUndispatched()) return;
        continue;
      }
      if (batches >= FLUSH_MAX_BATCHES) {
        this.drainingNow = true;
        return;
      }
      if ((await this.writeBatch(decided, o)) === "paced") return;
      batches++;
    }
  }

  /** 先頭から、まだ決めていない行の手前までを取る（「すること」を送るか決める前に、その記録を D1 に書かない） */
  private decidedHead(): OutboxRow[] {
    const head = this.sql
      .exec<OutboxRow>("SELECT seq, record, dispatched, failures FROM outbox ORDER BY seq LIMIT 50")
      .toArray();
    const end = head.findIndex((r) => r.dispatched === null);
    return end === -1 ? head : head.slice(0, end);
  }

  /**
   * 決めた記録の 1 batch を D1 に書く。paced: 1 時間に書く行の上限で書かなかった・isolated: 先頭の記録だけを片付けた・
   * written: 書けた。書けなければ D1WriteError を投げる
   */
  private async writeBatch(
    decided: OutboxRow[],
    o: { countFailures?: boolean },
  ): Promise<"paced" | "isolated" | "written"> {
    // 1 時間に書く行の上限。この時間帯の残りの枠に収まる分だけ書き、1 つも書けなければ止める
    const now = this.host.now();
    const health = this.host.d1Health();
    const statements = decided.map((row) => this.rowStatements(row));
    const pace = d1Take(
      health.written(now, true).rows,
      health.rowsPerHour(),
      statements.map((s) => s.length),
      now,
    );
    if (pace.nextAt !== null) {
      this.pacedAt = pace.nextAt;
      noteLimitHit(this.sql, "paced_at", now);
      return "paced";
    }
    const rows = decided.slice(0, pace.take);
    const batch = statements.slice(0, pace.take).flat();
    try {
      // D1 に残す文の無い記録だけなら、呼ばずに消す（空の batch は誤りになり、書けない状態と読み違える）
      if (batch.length > 0) await this.host.env().DB.batch(batch);
    } catch (error) {
      // 一時的でない誤りなら、先頭の記録だけを書いてみて、何度書いても落ちる記録なら別の表へ移す（後ろを止めない）
      if (
        o.countFailures === true &&
        isPermanentD1Error(errorMessage(error)) &&
        (await this.isolateHead(rows[0]))
      ) {
        return "isolated";
      }
      health.note(error);
      throw new D1WriteError(errorMessage(error));
    }
    if (batch.length > 0) health.note(null);
    this.host.transaction(() => {
      health.noteWritten(now, batch.length, rows.length);
      this.sql.exec(
        "DELETE FROM outbox WHERE seq <= ? AND dispatched IS NOT NULL",
        rows.at(-1)!.seq,
      );
    });
    return "written";
  }

  private rowStatements(row: { record: string; dispatched: number | null }): D1PreparedStatement[] {
    return recordStatements(
      this.host.env().DB,
      this.host.repository(),
      JSON.parse(row.record) as OutboxRecord,
      row.dispatched !== 1,
    );
  }

  /**
   * 送り待ちの先頭の記録だけを D1 に書く（50 行の batch が、一時的でない誤りで落ちたとき）。
   * 書けたら消して true（後ろへ進める）。一時的でない誤りで落ちたら回数を数え、D1_DEAD_AFTER 回に達したら outbox_dead へ
   * 移して true。ほかは false（50 行の batch の誤りとして扱う）
   */
  private async isolateHead(row: OutboxRow): Promise<boolean> {
    let statements: D1PreparedStatement[] = [];
    try {
      statements = this.rowStatements(row);
      if (statements.length > 0) await this.host.env().DB.batch(statements);
    } catch (error) {
      return this.headFailed(row, errorMessage(error));
    }
    this.host.transaction(() => {
      this.host.d1Health().noteWritten(this.host.now(), statements.length, 1);
      this.sql.exec("DELETE FROM outbox WHERE seq = ?", row.seq);
    });
    return true;
  }

  private headFailed(row: OutboxRow, message: string): boolean {
    if (!isPermanentD1Error(message)) return false;
    const failures = (row.failures ?? 0) + 1;
    if (failures < D1_DEAD_AFTER) {
      this.sql.exec("UPDATE outbox SET failures = ? WHERE seq = ?", failures, row.seq);
      return false;
    }
    this.host.transaction(() => {
      this.sql.exec(
        `INSERT INTO outbox_dead (seq, record, error, moved_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (seq) DO NOTHING`,
        row.seq,
        row.record,
        message.slice(0, 200),
        this.host.now(),
      );
      this.sql.exec("DELETE FROM outbox WHERE seq = ?", row.seq);
    });
    console.error("何度書いても D1 に書けない記録を、送り待ちから outbox_dead へ移しました", {
      seq: row.seq,
      error: message.slice(0, 200),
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
    const live = !isShadow(this.host.env().DIRECTOR_MODE);
    const sent: number[] = [];
    const actions: Action[] = [];
    for (const row of rows) {
      const r = JSON.parse(row.record) as OutboxRecord;
      if (live && mayDispatch(r)) {
        actions.push(actionOf(r));
        sent.push(row.seq);
      }
    }
    if (actions.length > 0) await this.host.dispatch(actions);
    for (const seq of sent) this.sql.exec("UPDATE outbox SET dispatched = 1 WHERE seq = ?", seq);
    this.sql.exec(
      "UPDATE outbox SET dispatched = 0 WHERE dispatched IS NULL AND seq <= ?",
      rows.at(-1)!.seq,
    );
    return true;
  }
}

type Sendable = RecordOf<"action" | "fire-again">;

/** 送る口に渡しうる記録（判定した時に影でなかった「すること」）。送るかは、送るときの DIRECTOR_MODE でも決まる */
function mayDispatch(r: OutboxRecord): r is Sendable {
  return r.kind === "fire-again" || (r.kind === "action" && r.shadow === false);
}

const actionOf = (r: Sendable): Action =>
  r.kind === "action" ? r.action : { type: "fire", ...r.request };
