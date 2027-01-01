import { d1DrainEndsAt, d1WriteRowsPerHour, type D1PaceVars, hourOf } from "./core/d1-pace.ts";
import { errorMessage } from "./core/retry.ts";
import type { SqlExec } from "./sql-meter.ts";

/** D1 に書けない間に、送り待ちの数をログに出す間隔（書けなくなったときは、すぐ出す） */
const D1_LOG_INTERVAL_MS = 10 * 60_000;

type D1Row = { failing: number; since: number; error: string | null };

/** オーケストレーターが渡すもの。差し替えの口を引けるよう、env などは呼ぶたびにオーケストレーターから引く */
type D1HealthHost = {
  /** オーケストレーターの数える包み */
  sql: SqlExec;
  env(): Env;
  now(): number;
  /** 書けないときのログに添える送り待ちの数 */
  outboxCounts(): { pending: number; undispatched: number };
  /** 書けない状態から書けるに戻った（d1_status を書き換えた後に呼ぶ。追いつきの印はオーケストレーターが立てる） */
  recovered(before: { failing: boolean; since: number }, now: number): void;
};

export function initD1StatusTable(sql: SqlExec): void {
  sql.exec(`
      -- オーケストレーターが D1 に書けているか（Issue #249。1 行だけ）。状態（書ける ⇔ 書けない）が変わったときだけ書く。
      -- failing: 1 なら書けない・since: その状態になった時刻・error: 書けなくなったときの誤り
      CREATE TABLE IF NOT EXISTS d1_status (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        failing INTEGER NOT NULL,
        since INTEGER NOT NULL,
        error TEXT
      );
    `);
}

export function initD1WritesTable(sql: SqlExec): void {
  sql.exec(`
      -- 時間帯（時刻の時間帯）ごとに D1 に書いた行（文）の数と記録の数（Issue #284。書き戻しのペース。今より前の時間帯は消す）
      CREATE TABLE IF NOT EXISTS d1_writes (
        hour INTEGER PRIMARY KEY,
        rows INTEGER NOT NULL,
        records INTEGER NOT NULL DEFAULT 0
      );
    `);
}

/** オーケストレーターが D1 に書けているか（表 d1_status）と、書いたペース（表 d1_writes） */
export class D1Health {
  private readonly host: D1HealthHost;
  /** D1 に書けないか（d1_status の写し。null は、まだ読んでいない） */
  private failing: boolean | null = null;
  private loggedAt = 0;

  constructor(host: D1HealthHost) {
    this.host = host;
  }

  private get sql(): SqlExec {
    return this.host.sql;
  }

  row(): D1Row | undefined {
    return this.sql
      .exec<D1Row>("SELECT failing, since, error FROM d1_status WHERE id = 1")
      .toArray()[0];
  }

  /**
   * D1 に書けた（error が null）・書けなかったことを覚える（オーケストレーターの `d1Status`）。状態（書ける ⇔ 書けない）が変わったときだけ書く
   * （D1 が元気な日に、出来事のたびに書かない）。
   * 書けないときのログは、書けなくなったときと、D1_LOG_INTERVAL_MS ごとに出す（送り待ちの数を添える）
   */
  note(error: unknown): void {
    const failing = error !== null;
    this.failing ??= this.row()?.failing === 1;
    const now = this.host.now();
    const changed = this.failing !== failing;
    if (changed) this.change(error, failing, now);
    if (!failing) {
      if (changed) console.log("オーケストレーターが D1 に書けるようになりました");
      return;
    }
    if (changed || now - this.loggedAt >= D1_LOG_INTERVAL_MS) {
      this.loggedAt = now;
      console.error(
        "オーケストレーターの記録を D1 に書けませんでした",
        this.host.outboxCounts(),
        error,
      );
    }
  }

  private change(error: unknown, failing: boolean, now: number): void {
    // 書けない → 書ける、なら、書けなくなった時刻を読んでから書き換える（追いつきの印）
    const before = failing ? undefined : this.row();
    this.sql.exec(
      `INSERT INTO d1_status (id, failing, since, error) VALUES (1, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           failing = excluded.failing, since = excluded.since, error = excluded.error`,
      failing ? 1 : 0,
      now,
      failing ? errorMessage(error).slice(0, 200) : null,
    );
    this.failing = failing;
    if (before !== undefined) {
      this.host.recovered({ failing: before.failing === 1, since: before.since }, now);
    }
  }

  /** `D1_WRITE_ROWS_PER_HOUR` */
  rowsPerHour(): number {
    return d1WriteRowsPerHour(this.host.env() as unknown as D1PaceVars);
  }

  /**
   * この時間帯に D1 に書いた行（文）の数と記録の数。prune: 今より前の時間帯の行を消す（flush のときだけ。
   * `/state` は読むだけ）
   */
  written(now: number, prune = false): { rows: number; records: number } {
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

  /** `GET /state` の `d1` のうち、書き戻しのペース */
  pace(pending: number, now: number) {
    const { rows, records } = this.written(now);
    const limit = this.rowsPerHour();
    return {
      writtenThisHour: rows,
      rowsPerHour: limit,
      drainEndsAt: d1DrainEndsAt({ pending, written: rows, records, limit, now }),
    };
  }

  noteWritten(now: number, rows: number, records: number): void {
    this.sql.exec(
      `INSERT INTO d1_writes (hour, rows, records) VALUES (?, ?, ?)
       ON CONFLICT (hour) DO UPDATE SET rows = rows + excluded.rows, records = records + excluded.records`,
      hourOf(now),
      rows,
      records,
    );
  }
}
