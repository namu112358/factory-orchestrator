import { usageDay } from "./core/sql-usage.ts";
import { isThrottled, nextThrottle, type ThrottleState } from "./core/throttle.ts";
import type { SqlExec } from "./sql-meter.ts";

/** オーケストレーターが書く量を絞っているか（`GET /state` の `sqlUsage.throttle`） */
export type ThrottleView = { active: boolean; since: number | null; ratio: number };

/**
 * オーケストレーターが渡すもの。設定の値（src/dispatch/ports.ts が読む）は、呼ぶたびに数で受ける（d1 は dispatch を読まない）。
 * 数えの書き出しの関門の中から呼ぶので、口はオーケストレーターの prototype のメソッド（meterMethods が包む）を呼ばない
 */
type ThrottleGateHost = {
  /** 数えに入れない本物の SQLite */
  real: SqlExec;
  now(): number;
  writtenLimit(): number;
  throttleRatio(): number;
  /** 日が替わって絞りから戻った（印を書き換えた後に呼ぶ。追いつきの印はオーケストレーターが立てる） */
  released(previous: ThrottleState | null, now: number): void;
};

export function initThrottleTable(sql: SqlExec): void {
  sql.exec(`
      -- 書く量を絞っている印（Issue #321。1 行だけ）。day: 絞りに入った UTC の日付・since: 入った時刻。日が替われば消す
      CREATE TABLE IF NOT EXISTS throttle (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        day TEXT NOT NULL,
        since INTEGER NOT NULL
      );
    `);
}

/**
 * 上限に当たった時刻を、オーケストレーターの表 outbox_drops に残す。書く量を抑えている間に呼ぶので、
 * その日の最初の 1 回だけ書く（2 回め以降は行を書かない）
 */
export function noteLimitHit(sql: SqlExec, column: "throttled_at" | "paced_at", now: number): void {
  sql.exec(
    `INSERT INTO outbox_drops (day, ${column}) VALUES (?, ?)
     ON CONFLICT (day) DO UPDATE SET ${column} = excluded.${column} WHERE ${column} IS NULL`,
    usageDay(now),
    now,
  );
}

/** 書く量の絞り（表 throttle） */
export class ThrottleGate {
  private readonly host: ThrottleGateHost;
  /** throttle の表の写し（undefined は、まだ読んでいない） */
  private state: ThrottleState | null | undefined = undefined;

  constructor(host: ThrottleGateHost) {
    this.host = host;
  }

  /** 絞りの状態（throttle の表。最初の 1 回だけ読む。数えに入れない本物の SQLite で読み書きする） */
  load(): ThrottleState | null {
    if (this.state === undefined) {
      const row = this.host.real
        .exec<{ day: string; since: number }>("SELECT day, since FROM throttle WHERE id = 1")
        .toArray()[0];
      this.state = row ? { day: row.day, since: row.since } : null;
    }
    return this.state;
  }

  /**
   * 数えを書く前の関門（SqlMeter.flush から呼ぶ）。written: 今日の書き込みの行（この合図の分を含む）。
   * 割合がしきい値を超えたら絞りに入り、UTC の日が替わるまで絞る。絞っている間は false（数えを書かない）
   */
  gate(written: number): boolean {
    const now = this.host.now();
    const current = this.load();
    const next = nextThrottle(current, {
      now,
      written,
      writtenLimit: this.host.writtenLimit(),
      throttleRatio: this.host.throttleRatio(),
    });
    if (next !== current) {
      try {
        this.write(current, next, written, now);
      } catch (error) {
        console.error("書く量の絞りの印を書けませんでした", error);
      }
      this.state = next;
    }
    return !isThrottled(next, now);
  }

  private write(
    current: ThrottleState | null,
    next: ThrottleState | null,
    written: number,
    now: number,
  ): void {
    if (next === null) {
      this.host.real.exec("DELETE FROM throttle WHERE id = 1");
      console.log("日が替わったので、書く量の絞りを戻しました", { since: current?.since });
      // 絞りから戻ったので、すぐのアラームで開いている Issue を読み直す
      this.host.released(current, now);
    } else {
      this.host.real.exec(
        "INSERT OR REPLACE INTO throttle (id, day, since) VALUES (1, ?, ?)",
        next.day,
        next.since,
      );
      console.warn("今日の書き込みがしきい値を超えたので、日が替わるまで書く量を絞ります", {
        written,
        writtenLimit: this.host.writtenLimit(),
        throttleRatio: this.host.throttleRatio(),
      });
      noteLimitHit(this.host.real, "throttled_at", now);
    }
  }

  view(now: number): ThrottleView {
    const state = this.load();
    const active = isThrottled(state, now);
    return {
      active,
      since: active ? (state?.since ?? null) : null,
      ratio: this.host.throttleRatio(),
    };
  }
}
