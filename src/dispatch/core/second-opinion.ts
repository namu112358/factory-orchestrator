import type { LabelRunResult } from "./issue-label.ts";

/**
 * リファインメントの後の 2 つめの見立ての結果。
 * agreed: 危険度と手間が、リファインメントの見立て以下だった・raised: どちらかが重く、重いほうを採った
 * ignored: 重かったが、「記録だけ」のリポジトリなので採らなかった
 * ほかは 2 つめを取れず、リファインメントの見立てで進めた（no-key: キーが無い・unreachable: Claude API か GitHub に届かない・
 * not-open: Issue が閉じている・paused: 動かし方が「stop」なので聞かない）
 */
export type OpinionResult =
  | "calling"
  | "agreed"
  | "raised"
  | "ignored"
  | "no-key"
  | "unreachable"
  | "not-open"
  | "paused"
  | Extract<
      LabelRunResult,
      "over-limit" | "bad-key" | "billing" | "spend-limit" | "rejected" | "unusable"
    >;
