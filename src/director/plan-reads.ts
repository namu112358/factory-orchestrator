/** 見直しが GitHub を読んだ回数と、読みのトークンの枠の残りの控え（docs/design/director.md の「読みの残りで止める」） */
import { latestRateLimit, type RateLimit, type TokenSource } from "../github/core/rate-limit.ts";
import { type ReadTokenEnv, type SourcedToken, sourcedReadToken } from "../github/read-token.ts";
import { type ReadHold, readHold, recheckAt } from "./core/read-hold.ts";
import type { PlanHost } from "./plan-host.ts";
import { countReads, type PlanSql, readsThisHour } from "./plan-store.ts";

/** 急ぐ見直しを後に回したとログに出した、理由（残りなら、トークンの出所も）ごとの動き出す時刻（それまでは、もう出さない） */
const TOLD_KEY = "plan.readHoldTold";

type Told = Record<string, number>;

/** 次に読むトークンの出所と、App から倒れたものか */
export type NextRead = Omit<SourcedToken, "token">;

/** この見直しと、時刻の来た急がない見直しを、until まで後に回す */
export const postpone = (
  sql: PlanSql,
  { issue, now, until }: { issue: number; now: number; until: number },
): unknown =>
  sql.exec(
    "UPDATE plan_pending SET due_at = ? WHERE issue = ? OR (urgent = 0 AND due_at <= ?)",
    until,
    issue,
    now,
  );

type Host = Pick<PlanHost, "sql" | "kv" | "env" | "now" | "githubFetch">;

export class PlanReads {
  private readonly host: Host;
  /** 今の見直しの間に見た、出所ごとの残り。応答ごとに行を書かないよう、見直しの終わりに 1 度だけ控えに移す */
  private readonly seen = new Map<TokenSource, RateLimit>();

  constructor(host: Host) {
    this.host = host;
  }

  /** 使い回せる App のトークンが無ければ GitHub に作りに行くので、同期の取引の外で呼ぶ */
  async next(): Promise<NextRead> {
    const { host } = this;
    const { source, fellBack } = await sourcedReadToken(
      host.env() as unknown as ReadTokenEnv,
      (input, init) => host.githubFetch(input, init),
      host.now(),
    );
    return { source, fellBack };
  }

  saw(rate: RateLimit, source: TokenSource): void {
    this.seen.set(source, latestRateLimit(this.seen.get(source) ?? null, rate));
  }

  /** 見直しの終わりに、読んだ回数と、見た残りを控える */
  count(now: number, calls: number): void {
    countReads(this.host.sql, now, calls);
    for (const [source, rate] of this.seen) {
      const { limit, remaining, resetAt } = latestRateLimit(this.rate(source), rate);
      this.host.sql.exec(
        `INSERT INTO plan_rate_limits (source, max, remaining, reset_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (source) DO UPDATE SET max = excluded.max, remaining = excluded.remaining,
           reset_at = excluded.reset_at`,
        source,
        limit,
        remaining,
        resetAt,
      );
    }
    this.seen.clear();
  }

  /** 後に回すなら、次に確かめる時刻。急ぐ見直しを回すときは、同じ時間帯に 1 回だけログに出す */
  hold(
    urgent: boolean,
    { source, fellBack }: NextRead,
    perHour: number | null,
    now: number,
  ): number | null {
    const rate = this.rate(source);
    const held = this.judge(urgent, rate, perHour, now);
    if (held === null) return null;
    if (urgent) this.tell(held, rate, source, now);
    return recheckAt(held, fellBack, now);
  }

  /** 急ぐ見直しも後に回す間なら、動き出す時刻（見るだけで、ログに出さない） */
  stoppedUntil({ source }: NextRead, perHour: number | null, now: number): number | null {
    return this.judge(true, this.rate(source), perHour, now)?.until ?? null;
  }

  private judge(
    urgent: boolean,
    rate: RateLimit | null,
    perHour: number | null,
    now: number,
  ): ReadHold | null {
    return readHold(urgent, { rate, spent: readsThisHour(this.host.sql, now), perHour }, now);
  }

  private tell(
    { reason, until }: ReadHold,
    rate: RateLimit | null,
    source: TokenSource,
    now: number,
  ): void {
    const told = this.host.kv.get<Told>(TOLD_KEY) ?? {};
    const key = reason === "rate-limit" ? `${reason}:${source}` : reason;
    if (now < (told[key] ?? 0)) return;
    this.host.kv.put(TOLD_KEY, { ...told, [key]: until });
    console.warn("急ぐ見直しを後に回しました（GitHub の読みの上限）", {
      reason,
      until: new Date(until).toISOString(),
      remaining: rate?.remaining ?? null,
      limit: rate?.limit ?? null,
    });
  }

  private rate(source: TokenSource): RateLimit | null {
    return (
      this.host.sql
        .exec<RateLimit>(
          'SELECT max AS "limit", remaining, reset_at AS "resetAt" FROM plan_rate_limits WHERE source = ?',
          source,
        )
        .toArray()[0] ?? null
    );
  }
}
