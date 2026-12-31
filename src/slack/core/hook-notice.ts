import * as v from "valibot";

import { finiteNumber, intAtLeast, nonEmptyText, record } from "../../flow/core/schema.ts";
import { slackTime } from "./judge-notice.ts";

/**
 * AI の回で、リポジトリの設定のフックが動かなくなった・また動いた知らせ。port: 起動の口の名前・issue と run: 動かなくなった最初の回・
 * since: その回を取った時刻・runs: 動いていなかった回の数・recoveredAt: また動いた回を取った時刻（止まっていれば null）
 */
export const HookNoticeSchema = record({
  kind: v.literal("hooks"),
  id: nonEmptyText(),
  port: nonEmptyText(),
  issue: intAtLeast(1),
  run: intAtLeast(1),
  since: finiteNumber,
  runs: intAtLeast(1),
  recoveredAt: v.nullable(finiteNumber),
});

export type HookNotice = v.InferOutput<typeof HookNoticeSchema>;

export function hookText(notice: HookNotice, repository: string): string {
  const { port, issue, run, since, recoveredAt } = notice;
  const where = `${repository} の起動の口 \`${port}\``;
  if (recoveredAt !== null)
    return `✅ ${where} で、リポジトリのフックがまた動きました（${slackTime(recoveredAt)}。動いていなかったのは ${slackTime(since)} から）`;
  const first = `<https://github.com/${repository}/issues/${issue}|#${issue}> の ${run} 回め`;
  return [
    `⚠️ ${where} で起動した AI の回で、リポジトリのフックが動いていません（最初の回は ${first}。${slackTime(since)}）`,
    "push の前の検査と、古い回の push を断る守りが効いていません",
    `直し方: この口の Routine に付けるリポジトリを ${repository} の 1 つだけにし、途中で足さないでください（docs/runbooks/add-repository.md の「フックが動く条件」）`,
  ].join("\n");
}
