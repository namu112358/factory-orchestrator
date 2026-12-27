/** 見直しが GitHub を読んだ回数と、読みのトークンの枠の残りの控え（docs/design/director.md の「読みの残りで止める」） */
import { hourOf } from "../d1/core/d1-pace.ts";
import { latestRateLimit, type RateLimit } from "../github/core/rate-limit.ts";
import { type ReadHold, readHold } from "./core/read-hold.ts";
import type { PlanHost } from "./plan-host.ts";

/** 急ぐ見直しを後に回したとログに出した、理由ごとの動き出す時刻（それまでは、もう出さない） */
const TOLD_KEY = "plan.readHoldTold";

type Told = Partial<Record<ReadHold["reason"], number>>;

export class PlanReads {
  private readonly host: Pick<PlanHost, "sql" | "kv">;
  /** 今の見直しの間に見た残り。応答ごとに行を書かないよう、見直しの終わりに 1 度だけ控えに移す */
  private seen: RateLimit | null = null;

  constructor(host: Pick<PlanHost, "sql" | "kv">) {
    this.host = host;
  }

  saw(rate: RateLimit): void {
    this.seen = latestRateLimit(this.seen, rate);
  }

  /** 見直しの終わりに、読んだ回数と、見た残りを控える */
  count(now: number, calls: number): void {
    this.host.sql.exec(
      `INSERT INTO plan_reads (hour, calls) VALUES (?, ?)
       ON CONFLICT (hour) DO UPDATE SET calls = calls + excluded.calls`,
      hourOf(now),
      calls,
    );
    if (this.seen === null) return;
    const { limit, remaining, resetAt } = latestRateLimit(this.rate(), this.seen);
    this.seen = null;
    this.host.sql.exec(
      `INSERT INTO plan_rate_limit (id, max, remaining, reset_at) VALUES (1, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET max = excluded.max, remaining = excluded.remaining,
         reset_at = excluded.reset_at`,
      limit,
      remaining,
      resetAt,
    );
  }

  /** 後に回すなら、理由と動き出す時刻。急ぐ見直しを回すときは、同じ時間帯に 1 回だけログに出す */
  hold(urgent: boolean, perHour: number | null, now: number): ReadHold | null {
    const rate = this.rate();
    const held = readHold(urgent, { rate, spent: this.spent(now), perHour }, now);
    if (held !== null && urgent) this.tell(held, rate, now);
    return held;
  }

  private tell({ reason, until }: ReadHold, rate: RateLimit | null, now: number): void {
    const told = this.host.kv.get<Told>(TOLD_KEY) ?? {};
    if (now < (told[reason] ?? 0)) return;
    this.host.kv.put(TOLD_KEY, { ...told, [reason]: until });
    console.warn("急ぐ見直しを後に回しました（GitHub の読みの上限）", {
      reason,
      until: new Date(until).toISOString(),
      remaining: rate?.remaining ?? null,
      limit: rate?.limit ?? null,
    });
  }

  private rate(): RateLimit | null {
    return (
      this.host.sql
        .exec<RateLimit>(
          'SELECT max AS "limit", remaining, reset_at AS "resetAt" FROM plan_rate_limit',
        )
        .toArray()[0] ?? null
    );
  }

  private spent(now: number): number {
    const hour = hourOf(now);
    this.host.sql.exec("DELETE FROM plan_reads WHERE hour < ?", hour);
    return (
      this.host.sql
        .exec<{ calls: number }>("SELECT calls FROM plan_reads WHERE hour = ?", hour)
        .toArray()[0]?.calls ?? 0
    );
  }
}
