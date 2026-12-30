/** サーバーの時刻で、休みの終わりを過ぎてから読むための余裕 */
const END_MARGIN_MS = 1000;
/** 休みの終わりに読み直せなかったときに、もう一度読むまで */
const RETRY_MS = 60_000;
/** 長い休みでも、これより間を空けない（setInterval の上限も超えない） */
const READ_MAX_MS = 60 * 60_000;

/** GET /rests の答え。now: 答えたときの、サーバーの時刻 */
type Rests = {
  now: number;
  repositories: readonly { rests: readonly { until: number; resting: boolean }[] }[];
};

/**
 * 休みを読み直すまでの長さ（いちばん早い休みの終わり。休みが無ければ false）。
 * 端末の時計は合っているとは限らないので、サーバーの時刻どうしで比べる
 */
export function restReadAfter(read: Rests | undefined, failed: boolean): number | false {
  const ends = (read?.repositories ?? [])
    .flatMap((r) => r.rests)
    .filter((rest) => rest.resting)
    .map((rest) => rest.until);
  if (read === undefined || ends.length === 0) return false;
  const left = Math.min(...ends) - read.now + END_MARGIN_MS;
  return Math.min(left, failed ? RETRY_MS : READ_MAX_MS);
}
