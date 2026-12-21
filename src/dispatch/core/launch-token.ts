/**
 * 起動の札（起動ごとに 1 つ。`/claim` で名乗るのに使う）。fits は、渡された札が、その Issue と回に作った札と合うか。
 * 使った札は、使ったのと同じセッション（session_id）の取り直しだけを通す
 */
export type LaunchVerdict = "ok" | "unauthorized" | "expired" | "used";

type LaunchRow = { expiresAt: number; usedBy: string | null; usedAt: number | null };

export function launchVerdict(
  row: LaunchRow | null,
  fits: boolean,
  sessionId: string | undefined,
  now: number,
): LaunchVerdict {
  if (!row || !fits) return "unauthorized";
  if (row.usedAt !== null) {
    return sessionId !== undefined && row.usedBy === sessionId ? "ok" : "used";
  }
  return now < row.expiresAt ? "ok" : "expired";
}

/** `/claim` をどちらで通したか（key: Routine の環境に置いた共有の合言葉・token: 起動の札） */
export type ClaimAuth = "key" | "token";
