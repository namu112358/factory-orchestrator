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
  /** チェックの判定の頼みを、次に積み直す時刻（アラームのたびに先へ進むので、failed のときも待たせない） */
  checkRetry: number | null;
};

const earlier = (next: number | null, at: number): number =>
  next === null ? at : Math.min(next, at);

export const earliest = (a: number | null, b: number | null): number | null =>
  b === null ? a : earlier(a, b);

/** 見直しと再通知の早い方。失敗の後は、どちらも見ずに RETRY_MS 後 */
function plannedAt(i: AlarmInput, retry: number): number | null {
  if (i.failed) return retry;
  return earliest(i.nextDue, i.remind);
}

/** 残った記録（送り待ち・送っていない知らせ）を書き直す時刻 */
function leftoverAt(i: AlarmInput, retry: number): number | null {
  // 1 時間に書く行の上限で止めている間は、送り待ちの書き直しを、次に書ける時刻（次の時間帯の始まり）まで待つ
  const paced = i.pacedUntil !== null && i.pacedUntil > i.now ? i.pacedUntil : null;
  if (i.pending && paced === null) return retry;
  const rewrite = i.pending ? paced : null;
  return i.unsent() ? earlier(rewrite, retry) : rewrite;
}

/**
 * アラームを掛ける時刻（null は外す）。期限も残った記録も無ければ外す。
 * 記録が残っているときは RETRY_MS 後より遅くしない。失敗の後は RETRY_MS 後に掛ける
 */
export function nextAlarmAt(i: AlarmInput): number | null {
  const retry = i.now + i.retryMs;
  let next = earliest(plannedAt(i, retry), i.checkRetry);
  next = earliest(next, leftoverAt(i, retry));
  // flush が上限で止めたなら、続きをすぐ書く
  if (i.draining) next = earlier(next, i.now + i.drainMs);
  // 書けない状態から戻った印があれば、すぐのアラームで読み直す（読み直しが失敗した回は RETRY_MS 後）
  if (!i.failed && i.catchUp) next = i.now;
  return next;
}
