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
