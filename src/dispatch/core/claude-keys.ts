import { limitMs } from "../../flow/core/limits.ts";

/**
 * Claude API のキーが使えなかった理由。
 * refused: ほかの理由で断られたが、同じ問いが次のキーでは通った（問いの誤りと同じ 400 で断られ、文でも見分けられないもの）
 */
type KeyFailure = "bad-key" | "billing" | "spend-limit" | "rate-limited" | "refused";

export type KeyTrouble = { failure: KeyFailure; restMs: number };

const REST_MS = limitMs("claude-key-rest");
/** Retry-After の無い 429 */
const SHORT_REST_MS = limitMs("claude-key-short-rest");

const TIER_LIMIT = "enforced_spend_limit_reached";
/** Claude API の符号ではなく、文から見分けたときに使う値 */
const OWN_LIMIT = "own_spend_limit";
const OWN_LIMIT_MESSAGE = /^You have reached your specified (?:workspace )?API usage limits/u;

/**
 * 失敗の符号。自分で決めた月の上限に達した 400 には符号が無く、問いの誤りと見分けられるのは文の始まりだけ
 * （https://platform.claude.com/docs/en/api/rate-limits の「Setting your own spend limit」）。文が変わったら、ただの 400 に戻る
 */
export const claudeErrorCode = (code: string | null, message: string): string | null =>
  code ?? (OWN_LIMIT_MESSAGE.test(message) ? OWN_LIMIT : null);

export const isSpendLimit = (code: string | null): boolean =>
  code === TIER_LIMIT || code === OWN_LIMIT;

const BY_STATUS: Readonly<Record<number, KeyFailure>> = {
  401: "bad-key",
  402: "billing",
  403: "bad-key",
};

/** 時間切れと衝突は、4xx でも、どのキーでも起きる */
const isRefusal = (status: number): boolean =>
  status >= 400 && status < 500 && ![408, 409].includes(status);

export type ClaudeError = { status: number | null; code: string | null; retryAfter: number | null };

/**
 * 次のキーに回す失敗か。null は、どのキーでも同じ失敗（届かない・サーバーの誤り）。
 * 直ったかは分からないので、1 時間たったらもう一度、元の順で試す
 */
export function keyTrouble({ status, code, retryAfter }: ClaudeError): KeyTrouble | null {
  if (status === null || !isRefusal(status)) return null;
  if (isSpendLimit(code)) return { failure: "spend-limit", restMs: REST_MS };
  return status === 429
    ? {
        failure: "rate-limited",
        restMs: retryAfter === null ? SHORT_REST_MS : retryAfter * 1000,
      }
    : { failure: BY_STATUS[status] ?? "refused", restMs: REST_MS };
}

/** どのキーでも駄目だったとき、待てば通るもの（回数の上限）があれば、それを全体の結果にする */
export const waitsFor = ({ failure }: KeyTrouble): boolean => failure === "rate-limited";
