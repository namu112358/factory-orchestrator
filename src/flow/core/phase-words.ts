import type { Phase } from "./types.ts";

/** 人に見せる、状態の名前（盤面と管理画面） */
export const PHASE_NAME: Readonly<Record<Phase, string>> = {
  "refine-wait": "リファインメントの待ち",
  refining: "リファインメント中",
  "implement-wait": "実装の待ち",
  implementing: "実装中",
  "review-wait": "レビュー待ち",
  "approve-wait": "Approve 待ち",
  "fix-wait": "直しの待ち",
  fixing: "直し中",
  "human-wait": "人待ち",
  "human-driven": "人が進める",
  done: "終わり",
};
