import { type MergeMode, mergeModeOf } from "../flow/core/change-class.ts";
import { mayUseTrunk } from "./core/merge-queue.ts";

/**
 * D1 の記録の表のリポジトリの列（owner/name）に入れる値（docs/design/repositories.md）。
 * 同じコードをリポジトリごとに分けて配り、D1 は 1 つを共有するので、記録を書く所はどこも、この値を入れ、
 * 受け箱など自分の行だけを読む所は、この値で絞る。無ければ空文字（1 つのリポジトリで動く配り方では、設定が空のままでよい）。
 */
export function repositoryOf(env: { GITHUB_REPOSITORY?: string }): string {
  return env.GITHUB_REPOSITORY ?? "";
}

/**
 * 選んだ Merge Mode（知らない値は慎重型）。選んでいなければ undefined。wrangler.jsonc に書かない任意の設定なので、生成した Env の型には無い
 */
export const chosenMergeMode = (env: object): MergeMode | undefined => {
  const { MERGE_MODE } = env as { MERGE_MODE?: string };
  return MERGE_MODE ? mergeModeOf(MERGE_MODE) : undefined;
};

/** Trunk Merge Protection を入れたか。chosenMergeMode と同じく、任意の設定 */
export const usesTrunkMergeProtection = (env: object): boolean =>
  (env as { TRUNK_MERGE_PROTECTION?: string }).TRUNK_MERGE_PROTECTION === "true";

/** レビューのスレッドを第三者役の判定の対象にするか。chosenMergeMode と同じく、任意の設定 */
export const judgesReviewThreads = (env: object): boolean =>
  (env as { REVIEW_THREAD_JUDGE?: string }).REVIEW_THREAD_JUDGE === "true";

/** Trunk Auto Merge を入れたか。合否のチェックの無いまま列に入れないように、Trunk Merge Protection も要る */
export const usesTrunkAutoMerge = (env: object): boolean => {
  const { TRUNK_AUTO_MERGE, MERGE_QUEUE_CHECK } = env as Record<string, string | undefined>;
  return (
    TRUNK_AUTO_MERGE === "true" && usesTrunkMergeProtection(env) && mayUseTrunk(MERGE_QUEUE_CHECK)
  );
};
