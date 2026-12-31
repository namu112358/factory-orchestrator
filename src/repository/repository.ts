import {
  type ApprovalMode,
  approvalModeOf,
  type MergeMode,
  mergeModeOf,
  type ReviewScope,
  reviewScopeOf,
} from "../flow/core/change-class.ts";
import { mayUseTrunk } from "./core/merge-queue.ts";
import type { UnreadSettings } from "./core/registry.ts";

/**
 * D1 の記録の表のリポジトリの列（owner/name）に入れる値（docs/design/repositories.md）。
 * 同じコードをリポジトリごとに分けて配り、D1 は 1 つを共有するので、記録を書く所はどこも、この値を入れ、
 * 受け箱など自分の行だけを読む所は、この値で絞る。無ければ空文字（1 つのリポジトリで動く配り方では、設定が空のままでよい）。
 */
export function repositoryOf(env: { GITHUB_REPOSITORY?: string }): string {
  return env.GITHUB_REPOSITORY ?? "";
}

/**
 * 承認の判定に使う止め方。選んでいなければ undefined。wrangler.jsonc に書かない任意の設定なので、生成した Env の型には無い
 */
export const chosenApprovalMode = (env: object): ApprovalMode | undefined => {
  const { MERGE_MODE, COSTS_CAPPED } = env as { MERGE_MODE?: string; COSTS_CAPPED?: string };
  return MERGE_MODE ? approvalModeOf(MERGE_MODE, COSTS_CAPPED) : undefined;
};

/** 今の「レビューする対象」の段。承認の要否は、支払い先の上限を確かめていない自律型を分ける chosenApprovalMode で決める */
export const chosenReviewScope = (env: object): ReviewScope | undefined => {
  const mode = chosenApprovalMode(env);
  return mode && reviewScopeOf(mode);
};

/** 迷ったときの進め方（`/claim` の merge_mode） */
export const chosenMergeMode = (env: object): MergeMode | undefined => {
  const mode = chosenApprovalMode(env);
  return mode && mergeModeOf(mode);
};

/** 守りの設定を読めなかったわけ（core/registry.ts・scope.ts が、環境変数と一緒に渡す）。読めていれば undefined */
export const unreadSettingsOf = (env: object): UnreadSettings | undefined =>
  (env as { unreadSettings?: UnreadSettings }).unreadSettings;

/**
 * 承認の要否のチェックを書くリポジトリか。settings が壊れると Merge Mode も読めないので、選んでいないのと取り違えない
 * （そのときは AI の回の PR にだけ書く。src/dispatch/approval-check.ts）
 */
export const checksApproval = (env: object): boolean =>
  chosenMergeMode(env) !== undefined || unreadSettingsOf(env) === "malformed";

/** Trunk Merge Protection を入れたか。chosenMergeMode と同じく、任意の設定 */
export const usesTrunkMergeProtection = (env: object): boolean =>
  (env as { TRUNK_MERGE_PROTECTION?: string }).TRUNK_MERGE_PROTECTION === "true";

/** Trunk Auto Merge を入れたか。合否のチェックの無いまま列に入れないように、Trunk Merge Protection も要る */
export const usesTrunkAutoMerge = (env: object): boolean => {
  const { TRUNK_AUTO_MERGE, MERGE_QUEUE_CHECK } = env as Record<string, string | undefined>;
  return (
    TRUNK_AUTO_MERGE === "true" && usesTrunkMergeProtection(env) && mayUseTrunk(MERGE_QUEUE_CHECK)
  );
};
