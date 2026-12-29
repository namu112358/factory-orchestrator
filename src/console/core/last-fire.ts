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

/**
 * その口の Routine に貼った指示文が古いか（`/claim` に、貼った版の paste が無い）。`/claim` が来ていなければ、分からないので言わない。
 * 起動に成功した口だけを見る（失敗した後に別の口で起動した回の `/claim` は、別の Routine のもの）
 */
export const pasteOutdated = (
  fire: { result: string | null },
  claim: { found: boolean; pasted: boolean },
): boolean => fire.result === "fired" && claim.found && !claim.pasted;
