import { directorOpOf, opsView, usageDay, type OpRows } from "./core/sql-usage.ts";

/** 指揮が使う SQLite の口（`exec` だけ）。数える包み（SqlMeter.sql）と本物の両方がこの形 */
export type SqlExec = Pick<SqlStorage, "exec">;

/**
 * 数えの表（指揮のスキーマ作成で作る。docs/director.md）。
 * sql_usage: 1 日 1 行の合計（Issue #285 の形。今は書かず、配った日の前の版の分を読むだけ）。
 * sql_usage_ops: 日と動きごとの行（Issue #309。合計は、この表の日の行と sql_usage の日の行を足したもの）。
 * meter_written: 数えそのものの書き込みの行（動き `meter`）。別の行にすると 1 合図の書き込みが 2 行になるので、
 * その合図の動きの行に足して持つ
 */
export const SQL_USAGE_TABLE = `
  CREATE TABLE IF NOT EXISTS sql_usage (
    day TEXT PRIMARY KEY,
    rows_read INTEGER NOT NULL,
    rows_written INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sql_usage_ops (
    day TEXT NOT NULL,
    op TEXT NOT NULL,
    rows_read INTEGER NOT NULL,
    rows_written INTEGER NOT NULL,
    meter_written INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, op)
  ) WITHOUT ROWID;
`;

/** 数えの書き込みの動き */
const METER_OP = "meter";

/** 合図の外側で、名前を知らないときの動き */
const OTHER_OP = "other";

type Tracked = { cursor: SqlStorageCursor<Record<string, SqlStorageValue>>; op: string };

/** 1 回に書き出す、動きごとの行 */
export type OpWrite = { op: string } & OpRows;

/**
 * 指揮の SQLite の読み書きの行を、UTC の日と動きごとに数える薄い包み（Issue #285・#309）。
 * `exec` が返したカーソルを、そのときの動きと一緒に覚えておき、合図の終わり（enter と leave が釣り合ったとき）に、
 * 覚えたカーソルの `rowsRead`・`rowsWritten`（カーソルを読み進めた後に確定する）を動きごとに合計して、
 * sql_usage_ops の日と動きの行へ 1 回の文で足す。この書き込み自体の行も、次の書き出しで動き `meter` として数えに含める
 * （その合図の動きの行の meter_written に足す。合図がほかに行を使っていなければ書かずに持ち越す）。
 * 動きは、合図の外側のメソッドの名前で決める（src/core/sql-usage.ts の directorOpOf）。合図が重なった（前の合図の
 * await の間に次の合図が来た）ときは、全部が終わったときに 1 回だけ書き、後から入った合図の動きに寄せる（合計は変わらない）。
 */
export class SqlMeter {
  /** 数える包み。呼び出し側の読み方は本物と同じ */
  readonly sql: SqlExec;
  private tracked: Tracked[] = [];
  private depth = 0;
  /** 包んだメソッドを同期で実行している深さ（0 なら、合図の外側か await の後） */
  private syncDepth = 0;
  /** 今の動き */
  private current: string = OTHER_OP;
  /** 書かずに持ち越した、数えそのものの書き込みの行 */
  private carry = 0;
  private readonly real: SqlExec;
  private readonly now: () => number;
  /**
   * 書き出す前に聞く関門（Issue #321）。今日の書き込みの行（書いた分とこれから書く分）を渡し、false なら書かずに捨てる
   * （絞っている間は数えを書かない）。無ければ、いつも書く
   */
  private gate: ((written: number) => boolean) | null = null;
  /** 今日書いた書き込みの行の合計の控え（関門に渡すため。日が替わったら読み直す） */
  private recorded: { day: string; written: number } | null = null;

  constructor(real: SqlExec, now: () => number) {
    this.real = real;
    this.now = now;
    const exec = <T extends Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): SqlStorageCursor<T> => {
      const cursor = this.real.exec<T>(query, ...bindings);
      this.tracked.push({
        cursor: cursor as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>,
        op: this.current,
      });
      return cursor;
    };
    this.sql = { exec };
  }

  /**
   * 合図の始め。method は包んだメソッドの名前。合図の外側なら、その名前の動きにする（知らない名前は `other`）。
   * 入れ子でも、同期の中から呼ばれたのでなく、名前の動きを知っていれば、後から入った合図としてその動きにする
   */
  enter(method = ""): void {
    const op = directorOpOf(method);
    if (this.depth === 0) this.current = op ?? OTHER_OP;
    else if (this.syncDepth === 0 && op !== null) this.current = op;
    this.depth++;
  }

  /** 合図の終わり。重なった合図が全部終わったら書き出す */
  leave(): void {
    this.depth = Math.max(0, this.depth - 1);
    if (this.depth === 0) this.flush();
  }

  /** 合図の中で、この後の行を別の動きに数える（アラームの中の見直しと書き戻しを分ける） */
  label(op: string): void {
    this.current = op;
  }

  /** 包んだメソッドを同期で実行する（その間に中から呼ぶメソッドは、動きを変えない） */
  runSync<R>(fn: () => R): R {
    this.syncDepth++;
    try {
      return fn();
    } finally {
      this.syncDepth--;
    }
  }

  /** 書き出す前に聞く関門を置く（Issue #321。指揮が絞っているかを決める） */
  setGate(gate: (written: number) => boolean): void {
    this.gate = gate;
  }

  /**
   * 覚えたカーソルの行を動きごとに合計して、日と動きの行へ足す（足す量が 0 なら書かない）。数えの失敗で指揮を止めない。
   * 関門が書かないと答えたら、書かずに捨てる（持ち越しも捨てる。絞っている間の数えは残さない）
   */
  flush(): void {
    const pending = this.pending();
    this.tracked = [];
    const ops = pending.filter((r) => r.op !== METER_OP);
    const meter =
      this.carry + pending.reduce((n, r) => n + (r.op === METER_OP ? r.rowsWritten : 0), 0);
    if (ops.length === 0) {
      this.carry = meter;
      return;
    }
    this.carry = 0;
    try {
      const day = usageDay(this.now());
      const adding = ops.reduce((n, r) => n + r.rowsWritten, 0) + meter;
      if (this.gate) {
        const written = this.writtenOf(day) + adding;
        if (!this.gate(written)) return;
      }
      this.write(day, ops, meter);
      if (this.recorded?.day === day) this.recorded.written += adding;
    } catch (error) {
      console.error("指揮の読み書きの行を書けませんでした", error);
    }
  }

  /** その日に書いた書き込みの行の合計（控えが無い・別の日なら、表から読み直す。読みは数えに入れない） */
  private writtenOf(day: string): number {
    if (this.recorded?.day === day) return this.recorded.written;
    const legacy =
      this.real
        .exec<{ n: number }>("SELECT rows_written AS n FROM sql_usage WHERE day = ?", day)
        .toArray()[0]?.n ?? 0;
    const ops =
      this.real
        .exec<{ n: number | null }>(
          "SELECT SUM(rows_written + meter_written) AS n FROM sql_usage_ops WHERE day = ?",
          day,
        )
        .toArray()[0]?.n ?? 0;
    this.recorded = { day, written: legacy + ops };
    return this.recorded.written;
  }

  /** 今日の数え（書いた行と、まだ書いていない分の合計）と、動きごとの数え */
  today(): { day: string; rowsRead: number; rowsWritten: number; ops: Record<string, OpRows> } {
    const day = usageDay(this.now());
    const legacy = this.real
      .exec<{ rows_read: number; rows_written: number }>(
        "SELECT rows_read, rows_written FROM sql_usage WHERE day = ?",
        day,
      )
      .toArray()[0];
    const written = this.real
      .exec<{ op: string; rows_read: number; rows_written: number; meter_written: number }>(
        "SELECT op, rows_read, rows_written, meter_written FROM sql_usage_ops WHERE day = ?",
        day,
      )
      .toArray()
      .flatMap((r) => [
        { op: r.op, rowsRead: r.rows_read, rowsWritten: r.rows_written },
        { op: METER_OP, rowsRead: 0, rowsWritten: r.meter_written },
      ]);
    const ops = opsView([
      ...written,
      ...this.pending(),
      { op: METER_OP, rowsRead: 0, rowsWritten: this.carry },
    ]);
    let rowsRead = legacy?.rows_read ?? 0;
    let rowsWritten = legacy?.rows_written ?? 0;
    for (const r of Object.values(ops)) {
      rowsRead += r.rowsRead;
      rowsWritten += r.rowsWritten;
    }
    return { day, rowsRead, rowsWritten, ops };
  }

  /** まだ書いていない、動きごとの行（行が 0 の動きは除く） */
  private pending(): OpWrite[] {
    const sum = new Map<string, OpRows>();
    for (const { cursor, op } of this.tracked) {
      const s = sum.get(op) ?? { rowsRead: 0, rowsWritten: 0 };
      sum.set(op, {
        rowsRead: s.rowsRead + cursor.rowsRead,
        rowsWritten: s.rowsWritten + cursor.rowsWritten,
      });
    }
    return [...sum]
      .filter(([, r]) => r.rowsRead > 0 || r.rowsWritten > 0)
      .map(([op, r]) => ({ op, ...r }));
  }

  /**
   * 日と動きの行へ足す（1 合図につき 1 回の文。テストで回数を数える）。meter: 前の書き出しの書き込みの行（最初の動きの行に足す）
   */
  private write(day: string, ops: readonly OpWrite[], meter: number): void {
    const values = ops.map(() => "(?, ?, ?, ?, ?)").join(", ");
    const bindings = ops.flatMap((r, i) => [
      day,
      r.op,
      r.rowsRead,
      r.rowsWritten,
      i === 0 ? meter : 0,
    ]);
    const cursor = this.real.exec(
      `INSERT INTO sql_usage_ops (day, op, rows_read, rows_written, meter_written) VALUES ${values}
       ON CONFLICT(day, op) DO UPDATE SET rows_read = rows_read + excluded.rows_read,
         rows_written = rows_written + excluded.rows_written,
         meter_written = meter_written + excluded.meter_written`,
      ...bindings,
    );
    // この書き込み自体の行も、次の書き出しで数える
    this.tracked.push({
      cursor: cursor as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>,
      op: METER_OP,
    });
  }
}

/**
 * クラスの prototype のメソッドを、合図の始めと終わりで包む（指揮の RPC の 1 回の呼び出し・`alarm()` の 1 回が合図）。
 * 中から呼ぶメソッドも包まれるが、enter と leave が入れ子で数えるので、書き出しは外側の終わりの 1 回だけ。
 * 合図の動きは、外側のメソッドの名前で決める（SqlMeter.enter）。
 * Promise を返すメソッドは、Promise が終わったときに終える。meterOf が無い（作りかけ）ときは包まずに呼ぶ。
 * skip のメソッド（時計など、包みの中から呼ばれるもの）は包まない
 */
export function meterMethods<T extends object>(
  proto: T,
  meterOf: (self: T) => SqlMeter | undefined,
  skip: readonly string[] = [],
): void {
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === "constructor" || skip.includes(name)) continue;
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || typeof desc.value !== "function") continue;
    const original = desc.value as (...args: unknown[]) => unknown;
    Object.defineProperty(proto, name, {
      ...desc,
      value: function metered(this: T, ...args: unknown[]): unknown {
        const meter = meterOf(this);
        if (!meter) return original.apply(this, args);
        meter.enter(name);
        let result: unknown;
        try {
          result = meter.runSync(() => original.apply(this, args));
        } catch (error) {
          meter.leave();
          throw error;
        }
        if (result instanceof Promise) return result.finally(() => meter.leave());
        meter.leave();
        return result;
      },
    });
  }
}
