/** 受け箱の出来事を指揮へ渡すのに、この回数だけ続けて失敗したら、飛ばして記録に残す */
export const MAX_FORWARD_ATTEMPTS = 5;

/** 毎時の渡し直しで、1 回に読む行の数（1 ページ） */
export const FORWARD_PAGE_SIZE = 100;

/** 毎時の渡し直しで、1 回に試す行の数の上限（ページを読み進めて、ここで止める。残りは次の回） */
export const FORWARD_MAX_PER_RUN = 1000;

/** 渡すのに失敗した後の、失敗の回数と、飛ばすか */
export function afterForwardFailure(attempts: number): { attempts: number; skip: boolean } {
  const next = attempts + 1;
  return { attempts: next, skip: next >= MAX_FORWARD_ATTEMPTS };
}

/** 指揮の送り待ちの先頭の記録が、D1 の一時的でない誤りで、この回数だけ続けて落ちたら、別の表へ移して先へ進む（Issue #249） */
export const D1_DEAD_AFTER = 5;

/**
 * D1 の誤りが、同じ記録を何度書いても落ちるもの（制約に合わない・表や列が無い・文の誤り・値の型や数が合わない）か。
 * ここに無い誤り（1 日の書き込みの上限・つながらない・時間切れ・混んでいる・知らない言い回し）は、待てば通るとみなし、
 * 記録を別の表へ移さない（Issue #249。知らない一時的な誤りで、記録を移してしまわないため）
 */
export function isPermanentD1Error(message: string): boolean {
  return /SQLITE_CONSTRAINT|constraint failed|no such (table|column)|has no column named|syntax error|SQLITE_MISMATCH|datatype mismatch|too many SQL variables|SQLITE_RANGE/i.test(
    message,
  );
}

/**
 * 配り直しの直後、Worker が新しい版で指揮（Durable Object）が前の版のまま動き、指揮に無い関数を呼んで落ちた誤りか
 * （Issue #272。「The RPC receiver does not implement the method」。大文字小文字は問わない）
 */
export function isMissingMethodError(message: string): boolean {
  return /does not implement the method/i.test(message);
}

/** 受け口が指揮へ渡すとき、「関数が無い」で落ちたらやり直す回数（最初の 1 回を除く。Issue #272） */
export const MISSING_METHOD_RETRIES = 3;

/** 「関数が無い」で落ちた後、やり直すまで待つ時間（ミリ秒。合わせて MISSING_METHOD_RETRIES 回で 10 秒を超えない。Issue #272） */
export const MISSING_METHOD_RETRY_WAIT_MS = 2_000;
