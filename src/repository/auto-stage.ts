import { type AutoStage, autoStageOf } from "../flow/core/auto-stage.ts";

/** 行を読み直す間 */
const FRESH_MS = 60_000;

let known: { at: number; stage: AutoStage } | null = null;

/** テスト用。覚えた段階を忘れる */
export function forgetAutoStage(): void {
  known = null;
}

/**
 * 「自動で進める範囲」の今の段階（D1 の auto_scope_changes のいちばん新しい行）。どのリポジトリでも同じ値で、台帳の行と環境変数には
 * 置かない。読めなければ standard にし、覚えない。fresh なら、覚えを使わない（戻した直後に、前の段階で進めないため）
 */
export async function readAutoStage(
  db: D1Database,
  { now, fresh = false }: { now: number; fresh?: boolean },
): Promise<AutoStage> {
  const remembered = fresh ? null : known;
  if (remembered !== null && now - remembered.at < FRESH_MS) return remembered.stage;
  try {
    const row = await db
      .prepare("SELECT stage, per_day FROM auto_scope_changes ORDER BY id DESC LIMIT 1")
      .first<{ stage: unknown; per_day: unknown }>();
    known = { at: now, stage: autoStageOf(row) };
    return known.stage;
  } catch (error) {
    console.error("「自動で進める範囲」の設定を読めないので、標準として扱います", error);
    known = null;
    return "standard";
  }
}
