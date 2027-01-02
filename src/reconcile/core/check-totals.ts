const DAY = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 30;

/**
 * queries/ci-runner-time.sql が数えるチェックの行（check_results の列で書いた条件）。問い合わせの条件を変えるときは、ここも変える。
 * app_slug は NULL のことがあるので、数えない行は `NOT` でなく `IS NOT TRUE` で選ぶ
 */
export const COUNTED_CHECK = `(pr IS NOT NULL AND app_slug = 'github-actions'
  AND (name IN ('Dynamic CI', 'check', 'sonar') OR name GLOB 'check-*'))`;

/**
 * rows: 1 つの batch で入れる行。D1 の 1 つの文の時間の上限（30 秒）に当たらないように分ける。
 * batches: 1 回に流す batch の数の上限。掛けた数（2 万行）は、1 日に増えるチェックより多いので、残りは日ごとに減る
 */
export const TOTAL_LIMITS = { rows: 5000, batches: 4 } as const;

/** この時刻までに終わったチェックを、合計に入れる */
export function totalsUntil(now: number): number {
  return now - KEEP_DAYS * DAY;
}

/**
 * 合計を入れる回か。completed_at に索引が無く、1 回ごとに check_results を広く読むので、1 日 1 回にする。0 時（UTC）は、D1 の 1 日の
 * 上限が戻った直後
 */
export function isTotalsHour(scheduledTime: number): boolean {
  return new Date(scheduledTime).getUTCHours() === 0;
}
