/**
 * Claude API のキーが使えなかった理由。
 * refused: ほかの理由で断られたが、同じ問いが次のキーでは通った（キーに付けた月の上限に達すると、番号も符号も問いの誤りと同じ 400 になる）
 */
type KeyFailure = "bad-key" | "billing" | "spend-limit" | "rate-limited" | "refused";

export type KeyTrouble = { failure: KeyFailure; restMs: number };

const HOUR_MS = 60 * 60 * 1000;
/** Retry-After の無い 429 */
const SHORT_REST_MS = 60 * 1000;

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
  if (status !== 429) return { failure: BY_STATUS[status] ?? "refused", restMs: HOUR_MS };
  return code === "enforced_spend_limit_reached"
    ? { failure: "spend-limit", restMs: HOUR_MS }
    : {
        failure: "rate-limited",
        restMs: retryAfter === null ? SHORT_REST_MS : retryAfter * 1000,
      };
}

/** どのキーでも駄目だったとき、待てば通るもの（回数の上限）があれば、それを全体の結果にする */
export const waitsFor = ({ failure }: KeyTrouble): boolean => failure === "rate-limited";
