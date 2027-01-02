/** 見直しを、GitHub の読みの残りのために後に回すか（docs/design/director.md の「読みの残りで止める」） */
import { nextHourAt } from "../../d1/core/d1-pace.ts";
import { limitOf } from "../../flow/core/limits.ts";
import type { RateLimit } from "../../github/core/rate-limit.ts";

/** 残りが上限のこの割合（%）を切ったら後に回す。急がない見直しから先に止める */
const CALM_FLOOR_PERCENT = limitOf("read-floor-calm");
const URGENT_FLOOR_PERCENT = limitOf("read-floor-urgent");

/**
 * 個人のトークンに倒れて止まっている間、App のトークンを作れるかを確かめ直す間隔。作れなかった後に作り直さない間
 * （src/github/read-token.ts の RETRY_AFTER_MS）より長くする。目安で、測った値ではない
 */
export const APP_RECHECK_MS = 5 * 60_000;

/** rate-limit: GitHub の残りが少ない。reads-per-hour: 任意の上限 PLAN_READS_PER_HOUR に届いた */
export type ReadHold = { reason: "rate-limit" | "reads-per-hour"; until: number };

type ReadBudget = {
  /** 控えが無ければ null */
  rate: RateLimit | null;
  /** この 1 時間に読んだ回数 */
  spent: number;
  /** 置いていなければ null */
  perHour: number | null;
};

/**
 * 後に回さないなら null。控えが無い・枠が戻った後の控えは通す（止めると、読まないので控えが新しくならず、止まり続ける）
 */
export function readHold(
  urgent: boolean,
  { rate, spent, perHour }: ReadBudget,
  now: number,
): ReadHold | null {
  const floor = urgent ? URGENT_FLOOR_PERCENT : CALM_FLOOR_PERCENT;
  if (rate !== null && now < rate.resetAt && rate.remaining * 100 < rate.limit * floor) {
    return { reason: "rate-limit", until: rate.resetAt };
  }
  if (perHour !== null && spent >= (urgent ? perHour * 2 : perHour)) {
    return { reason: "reads-per-hour", until: nextHourAt(now) };
  }
  return null;
}

/**
 * 後に回した見直しを、次に確かめる時刻。App から個人のトークンに倒れている（fellBack）間は、個人の枠が戻る前に App に戻れることが
 * あるので、待ちきらない。任意の上限は、どのトークンで読んでも同じなので、次の時間帯まで待つ
 */
export const recheckAt = ({ reason, until }: ReadHold, fellBack: boolean, now: number): number =>
  fellBack && reason === "rate-limit" ? Math.min(until, now + APP_RECHECK_MS) : until;
