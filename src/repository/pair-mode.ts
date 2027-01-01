import { pairModeOn } from "../flow/core/pair-mode.ts";

/**
 * 「2 体で実装する」が今、入か（D1 の pair_mode_changes のいちばん新しい行）。切に戻した直後の回が 2 体で始まらないよう、値を覚えない。
 * 読めないとき（表が無いときも）は切にし、投げない（取れた回を落とさないため）
 */
export async function readPairMode(env: { DB: D1Database }): Promise<boolean> {
  try {
    const row = await env.DB.prepare(
      "SELECT mode FROM pair_mode_changes ORDER BY id DESC LIMIT 1",
    ).first<{ mode: unknown }>();
    return pairModeOn(row);
  } catch (error) {
    console.error("「2 体で実装する」の設定を読めないので、切として扱います", error);
    return false;
  }
}
