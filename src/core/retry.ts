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
 * D1 の誤りが、待てば通るもの（1 日の書き込みの上限・つながらない・時間切れ・混んでいる・中の誤り）か。
 * そうでない誤り（制約・表の形の食い違い・文の誤りなど）は、同じ記録を何度書いても落ちるとみなす（Issue #249）
 */
export function isTransientD1Error(message: string): boolean {
  return /row (write|read) limit|exceeded|network|connection|timed? ?out|timeout|overloaded|internal error|reset|unavailable|try again/i.test(
    message,
  );
}
