import { START_DEADLINE_MS } from "../../flow/core/rules.ts";

/**
 * その起動で `/claim` が届いたか。取れなかった `/claim` も届いたと数える（セッションが指示文どおりに動いた印のため）。
 * null は、まだ分からない（期限の前・起動が成功していない）
 */
export function claimArrived(
  fire: { result: string | null; called_at: number },
  found: boolean,
  now: number,
): boolean | null {
  if (found) return true;
  return fire.result === "fired" && now - fire.called_at > START_DEADLINE_MS ? false : null;
}
