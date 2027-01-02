import { limitOf } from "../../flow/core/limits.ts";

/** 受け箱の出来事をオーケストレーターへ渡すのに、この回数だけ続けて失敗したら、飛ばして記録に残す */
export const MAX_FORWARD_ATTEMPTS = limitOf("forward-attempts");

/** 毎時の渡し直しの 1 ページの行の数 */
export const FORWARD_PAGE_SIZE = 100;

/** 毎時の渡し直しで、1 回に試す行の数の上限（ページを読み進めて、ここで止める。残りは次の回） */
export const FORWARD_MAX_PER_RUN = limitOf("forward-per-run");

export function afterForwardFailure(attempts: number): { attempts: number; skip: boolean } {
  const next = attempts + 1;
  return { attempts: next, skip: next >= MAX_FORWARD_ATTEMPTS };
}

/** オーケストレーターの送り待ちの先頭の記録が、D1 の一時的でない誤りで、この回数だけ続けて落ちたら、別の表へ移して先へ進む */
export const D1_DEAD_AFTER = limitOf("d1-dead-after");

/**
 * D1 の誤りが、同じ記録を何度書いても落ちるもの（制約に合わない・表や列が無い・文の誤り・値の型や数が合わない）か。
 * ここに無い誤り（1 日の書き込みの上限・つながらない・時間切れ・混んでいる・知らない言い回し）は、待てば通るとみなし、
 * 記録を別の表へ移さない（知らない一時的な誤りで、記録を移してしまわないため）
 */
export function isPermanentD1Error(message: string): boolean {
  return /SQLITE_CONSTRAINT|constraint failed|no such (table|column)|has no column named|syntax error|SQLITE_MISMATCH|datatype mismatch|too many SQL variables|SQLITE_RANGE/iu.test(
    message,
  );
}

/**
 * 配り直しの直後、Worker が新しい版でオーケストレーター（Durable Object）が前の版のまま動き、オーケストレーターに無い関数を呼んで落ちた誤りか
 * （「The RPC receiver does not implement the method」）
 */
export function isMissingMethodError(message: string): boolean {
  return /does not implement the method/iu.test(message);
}

/** 受け口がオーケストレーターへ渡すとき、「関数が無い」で落ちたらやり直す回数（最初の 1 回を除く） */
export const MISSING_METHOD_RETRIES = limitOf("missing-method-retries");

/** 合わせて MISSING_METHOD_RETRIES 回で 10 秒を超えない */
export const MISSING_METHOD_RETRY_WAIT_MS = 2_000;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
