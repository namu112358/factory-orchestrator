import { LABELS } from "./labels.ts";

/** 標準の上限の外の Issue を、段階が「広い」ので人に聞かずに実装へ進めたとき、Issue に 1 回だけ書くコメントの文 */
export const wideNote = (run: number): string =>
  [
    `<!-- routines-metrics:wide-note run=${run} -->`,
    "危険度か手間が標準の上限より重い Issue を、**人に聞かずに実装へ進めました**。",
    "",
    "- 理由: 設定「レビューする対象」が「高危険度のみ」か「不可逆のみ」で、自動で始める 1 日の上限もあるためです（段階は「広い」）。",
    "- 止めるなら、`" + LABELS.human + "` を付けてください。",
  ].join("\n");
