/** Cron の予定の時刻を時に切り捨てた時刻 */
export function reconcileWindow(scheduledTime: number): number {
  return Math.floor(scheduledTime / 3_600_000) * 3_600_000;
}
