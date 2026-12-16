import { usageDay } from "./core/sql-usage.ts";

/** 指揮が使う SQLite の口（`exec` だけ）。数える包み（SqlMeter.sql）と本物の両方がこの形 */
export type SqlExec = Pick<SqlStorage, "exec">;

/** 数えの表（指揮のスキーマ作成で作る。1 日 1 行。docs/director.md） */
export const SQL_USAGE_TABLE = `
  CREATE TABLE IF NOT EXISTS sql_usage (
    day TEXT PRIMARY KEY,
    rows_read INTEGER NOT NULL,
    rows_written INTEGER NOT NULL
  );
`;

/**
 * 指揮の SQLite の読み書きの行を、UTC の日ごとに数える薄い包み（Issue #285）。
 * `exec` が返したカーソルを覚えておき、合図の終わり（enter と leave が釣り合ったとき）に、覚えたカーソルの
 * `rowsRead`・`rowsWritten`（カーソルを読み進めた後に確定する）を合計して、sql_usage の日付の行へ 1 回だけ足す。
 * 足す量が 0 なら書かない。この書き込み自体の行も、次の書き出しで数えに含める。
 * 合図が重なった（前の合図の await の間に次の合図が来た）ときは、全部が終わったときに 1 回だけ書く。
 */
export class SqlMeter {
  /** 数える包み。呼び出し側の読み方は本物と同じ */
  readonly sql: SqlExec;
  private cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  private depth = 0;
  private readonly real: SqlExec;
  private readonly now: () => number;

  constructor(real: SqlExec, now: () => number) {
    this.real = real;
    this.now = now;
    const exec = <T extends Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): SqlStorageCursor<T> => {
      const cursor = this.real.exec<T>(query, ...bindings);
      this.cursors.push(cursor);
      return cursor;
    };
    this.sql = { exec };
  }

  /** 合図の始め */
  enter(): void {
    this.depth++;
  }

  /** 合図の終わり。重なった合図が全部終わったら書き出す */
  leave(): void {
    this.depth = Math.max(0, this.depth - 1);
    if (this.depth === 0) this.flush();
  }

  /** 覚えたカーソルの行を合計して、日付の行へ足す（足す量が 0 なら書かない）。数えの失敗で指揮を止めない */
  flush(): void {
    const { rowsRead, rowsWritten } = this.pending();
    this.cursors = [];
    if (rowsRead === 0 && rowsWritten === 0) return;
    try {
      this.write(usageDay(this.now()), rowsRead, rowsWritten);
    } catch (error) {
      console.error("指揮の読み書きの行を書けませんでした", error);
    }
  }

  /** 今日の数え（書いた行と、まだ書いていない分の合計） */
  today(): { day: string; rowsRead: number; rowsWritten: number } {
    const day = usageDay(this.now());
    const row = this.real
      .exec<{ rows_read: number; rows_written: number }>(
        "SELECT rows_read, rows_written FROM sql_usage WHERE day = ?",
        day,
      )
      .toArray()[0];
    const pending = this.pending();
    return {
      day,
      rowsRead: (row?.rows_read ?? 0) + pending.rowsRead,
      rowsWritten: (row?.rows_written ?? 0) + pending.rowsWritten,
    };
  }

  private pending(): { rowsRead: number; rowsWritten: number } {
    let rowsRead = 0;
    let rowsWritten = 0;
    for (const cursor of this.cursors) {
      rowsRead += cursor.rowsRead;
      rowsWritten += cursor.rowsWritten;
    }
    return { rowsRead, rowsWritten };
  }

  /** 日付の行へ足す（1 合図につき 1 回。テストで回数を数える） */
  private write(day: string, rowsRead: number, rowsWritten: number): void {
    const cursor = this.real.exec(
      `INSERT INTO sql_usage (day, rows_read, rows_written) VALUES (?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET rows_read = rows_read + ?, rows_written = rows_written + ?`,
      day,
      rowsRead,
      rowsWritten,
      rowsRead,
      rowsWritten,
    );
    // この書き込み自体の行も、次の書き出しで数える
    this.cursors.push(cursor);
  }
}

/**
 * クラスの prototype のメソッドを、合図の始めと終わりで包む（指揮の RPC の 1 回の呼び出し・`alarm()` の 1 回が合図）。
 * 中から呼ぶメソッドも包まれるが、enter と leave が入れ子で数えるので、書き出しは外側の終わりの 1 回だけ。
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
        meter.enter();
        let result: unknown;
        try {
          result = original.apply(this, args);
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
