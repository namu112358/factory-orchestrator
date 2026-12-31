import * as v from "valibot";

import { finiteNumber, intAtLeast, nonEmptyText, record } from "../../flow/core/schema.ts";

/**
 * 判定のチェックが止まった・直った知らせ。since: 最初に落ちた時刻・recoveredAt: 直った時刻（止まっていれば null）・
 * pulls: 判定の無いまま残っている PR・lastRun: 最後に落ちたチェックの ID
 */
export const JudgeNoticeSchema = record({
  kind: v.literal("judge"),
  id: nonEmptyText(),
  check: nonEmptyText(),
  since: finiteNumber,
  recoveredAt: v.nullable(finiteNumber),
  pulls: v.array(intAtLeast(1)),
  lastRun: intAtLeast(1),
});

export type JudgeNotice = v.InferOutput<typeof JudgeNoticeSchema>;

/** 読む人の時間帯で出る、Slack の日時の書き方 */
export const slackTime = (at: number): string =>
  `<!date^${Math.floor(at / 1000)}^{date_num} {time}|${new Date(at).toISOString()}>`;

export function judgeText(notice: JudgeNotice, repository: string): string {
  const site = `https://github.com/${repository}`;
  const pulls = notice.pulls.map((pr) => `<${site}/pull/${pr}|#${pr}>`).join("・");
  if (notice.recoveredAt !== null)
    return [
      `✅ ${repository} の判定 \`${notice.check}\` が、また動きました（${slackTime(notice.recoveredAt)}。止まっていたのは ${slackTime(notice.since)} から）`,
      ...(pulls === ""
        ? []
        : [`止まっている間に落ち、流し直していない PR（閉じたものも含む）: ${pulls}`]),
    ].join("\n");
  return [
    `⚠️ ${repository} の判定 \`${notice.check}\` が止まっています（最初に落ちた時刻 ${slackTime(notice.since)}）`,
    `判定の無い PR: ${pulls}`,
    `API の上限・キー・障害を確かめてください: <${site}/runs/${notice.lastRun}|最後に落ちた実行>`,
  ].join("\n");
}
