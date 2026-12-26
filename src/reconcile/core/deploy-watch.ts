import type { DeployCheck, Worsened } from "../../slack/core/deploy-notice.ts";

const HOUR_MS = 60 * 60_000;

export const WATCH_MS = 24 * HOUR_MS;
export const BASELINE_DAYS = 7;
export const BASELINE_MS = BASELINE_DAYS * 24 * HOUR_MS;

/** これより少ない失敗は、たまたまと見分けられないので知らせない */
const MIN_BAD = 3;
/** 1 時間だけの失敗は、GitHub や Claude の一時の障害と見分けられない */
const MIN_BAD_HOURS = 2;
/** 1 つの Issue だけの失敗は、配布ではなくその Issue の事情のことが多い */
const MIN_BAD_SUBJECTS = 2;
/** 配る前の記録がこれより少なければ、比べられない */
const MIN_BEFORE = 5;
const MIN_RATE_RISE = 0.3;
/** 失敗の数しか分からないもの（inbox）は、1 時間あたりの数で比べる */
const MIN_PACE_RISE = 3;

export type DeployWatch = {
  version: string;
  deployedAt: number;
  checkedAt: number;
  notifiedAt: number | null;
};

/**
 * 今動いている版の見張り。版が変わっていたら、新しく始める。
 * createdAt は版を作った時刻で、前の版に戻したときは何日も前になる。動き始めた時刻は、前の版を最後に見た時刻より後なので、そこで切る
 */
export function nextWatch(
  previous: DeployWatch | null,
  current: { version: string; createdAt: number },
  now: number,
): DeployWatch {
  if (previous?.version === current.version) return { ...previous, checkedAt: now };
  const createdAt = Number.isFinite(current.createdAt) ? current.createdAt : now;
  const deployedAt = Math.min(now, Math.max(createdAt, previous?.checkedAt ?? 0));
  return { version: current.version, deployedAt, checkedAt: now, notifiedAt: null };
}

export const isWatching = (watch: DeployWatch, now: number): boolean =>
  watch.notifiedAt === null && now - watch.deployedAt <= WATCH_MS;

/** 配る前か後の一方の数。badHours: 失敗のあった時間帯の数・badSubjects: 失敗した相手（Issue など）の数 */
export type Tally = {
  check: DeployCheck;
  after: boolean;
  total: number;
  bad: number;
  badHours: number;
  badSubjects: number;
};

/** 失敗が、たまたまと見分けられるだけあるか */
const isClear = (after: Tally): boolean =>
  after.bad >= MIN_BAD && after.badHours >= MIN_BAD_HOURS && after.badSubjects >= MIN_BAD_SUBJECTS;

type Side = Worsened["before"];

const rateRose = (before: Side, after: Side): boolean =>
  before.total >= MIN_BEFORE &&
  after.bad / after.total - before.bad / before.total >= MIN_RATE_RISE;

const paceRose = (before: Side, after: Side, hoursAfter: number): boolean =>
  after.bad / hoursAfter >= (MIN_PACE_RISE * before.bad * HOUR_MS) / BASELINE_MS;

/** 配った後に、はっきり悪くなったものだけを返す。記録が足りず比べられないものは入れない */
export function worsenedChecks(
  tallies: readonly Tally[],
  watch: Pick<DeployWatch, "deployedAt">,
  now: number,
): Worsened[] {
  const beforeOf = (check: DeployCheck): Side => {
    const found = tallies.find((t) => t.check === check && !t.after);
    return { total: found?.total ?? 0, bad: found?.bad ?? 0 };
  };
  const hoursAfter = Math.max(1, (now - watch.deployedAt) / HOUR_MS);
  // 渡せなかった出来事だけでは、配る前に動いていたかが分からない。毎時の突き合わせの記録で確かめる
  const ranBefore = beforeOf("reconcile").total >= MIN_BEFORE;

  return tallies
    .filter((tally) => tally.after && isClear(tally))
    .map(({ check, total, bad }) => ({ check, before: beforeOf(check), after: { total, bad } }))
    .filter(({ check, before, after }) =>
      check === "inbox"
        ? ranBefore && paceRose(before, after, hoursAfter)
        : rateRose(before, after),
    );
}
