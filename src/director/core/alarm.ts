/**
 * 次のアラームを掛ける時刻の材料。読むと数えに入る値（送っていない知らせ）は、要るときだけ読むよう関数で受ける。
 * nextDue・catchUp は、failed のときは呼び手が読まない（null・false を渡してよい）
 */
export type AlarmInput = {
  now: number;
  /** 直前の処理が失敗した（RETRY_MS 後に掛ける。期限が過ぎたままでも詰めて回さない） */
  failed: boolean;
  retryMs: number;
  drainMs: number;
  /** いちばん近い見直しの時刻（期限は plan の「次に見直す時刻」として見直しに積んである） */
  nextDue: number | null;
  /** まだ来ていない人待ちの再通知の、いちばん近い時刻（影のときも、送らないと決めた記録を残すために鳴らす） */
  remind: number | null;
  /** 1 時間に書く行の上限で止めたときの、次に書ける時刻 */
  pacedUntil: number | null;
  /** 送り待ちが残っている */
  pending: boolean;
  /** 送っていない知らせがある（影なら false） */
  unsent: () => boolean;
  /** flush が 1 回に書く batch の上限で止めた（D1 が戻った後の溜まった記録） */
  draining: boolean;
  /** 書けない状態から戻った印がある */
  catchUp: boolean;
};

const earlier = (next: number | null, at: number): number =>
  next === null ? at : Math.min(next, at);

/**
 * アラームを掛ける時刻（null は外す）。期限も残った記録も無ければ外す。
 * 記録が残っているときは RETRY_MS 後より遅くしない。失敗の後は RETRY_MS 後に掛ける
 */
export function nextAlarmAt(i: AlarmInput): number | null {
  const retry = i.now + i.retryMs;
  let next = i.failed ? retry : i.nextDue;
  if (!i.failed && i.remind !== null) next = earlier(next, i.remind);
  // 1 時間に書く行の上限で止めている間は、送り待ちの書き直しを、次に書ける時刻（次の時間帯の始まり）まで待つ
  const paced = i.pacedUntil !== null && i.pacedUntil > i.now ? i.pacedUntil : null;
  if (i.pending && paced !== null) next = earlier(next, paced);
  if ((i.pending && paced === null) || i.unsent()) next = earlier(next, retry);
  // flush が上限で止めたなら、続きをすぐ書く
  if (i.draining) next = Math.min(next ?? i.now + i.drainMs, i.now + i.drainMs);
  // 書けない状態から戻った印があれば、すぐのアラームで読み直す（読み直しが失敗した回は RETRY_MS 後）
  if (!i.failed && i.catchUp) next = i.now;
  return next;
}
