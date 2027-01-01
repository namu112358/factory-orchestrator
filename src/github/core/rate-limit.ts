/** GitHub の応答の見出しにある、トークンの枠の残り。resetAt は枠が戻る時刻（UNIX 時刻のミリ秒） */
export type RateLimit = { limit: number; remaining: number; resetAt: number };

/** 読みのトークンの出所（app: GitHub App のインストール、personal: 個人の GITHUB_READ_TOKEN）。枠は出所ごとに別 */
export type TokenSource = "app" | "personal";

export type OnRateLimit = (rate: RateLimit, source: TokenSource) => void;

const countOf = (raw: string | null): number | null => {
  if (raw === null || !/^\d+$/u.test(raw.trim())) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
};

/**
 * 3 つの見出しのどれかが無い・読めない・上限が 0 なら null。REST の枠でない（GraphQL など）答えも null: 残りが別なので、混ぜると
 * 見直しを後に回す判定が狂う
 */
export function rateLimitOf(headers: { get(name: string): string | null }): RateLimit | null {
  if ((headers.get("x-ratelimit-resource") ?? "core") !== "core") return null;
  const limit = countOf(headers.get("x-ratelimit-limit"));
  const remaining = countOf(headers.get("x-ratelimit-remaining"));
  const reset = countOf(headers.get("x-ratelimit-reset"));
  if (remaining === null || reset === null) return null;
  return limit ? { limit, remaining, resetAt: reset * 1000 } : null;
}

/** 同じ出所の答えだけを比べる。応答は送った順に届くとは限らないので、同じ枠の中では小さい残りを、枠が替わっていれば新しい枠の値を採る */
export function latestRateLimit(kept: RateLimit | null, seen: RateLimit): RateLimit {
  if (kept === null || seen.resetAt > kept.resetAt) return seen;
  return seen.resetAt === kept.resetAt && seen.remaining < kept.remaining ? seen : kept;
}
