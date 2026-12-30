import * as v from "valibot";

import { intAtLeast, nonEmptyText, record } from "../../flow/core/schema.ts";

/** 第三者役の判定を、PR のレビューのスレッドに書けなかった知らせ。replies: 返信できなかった数・closes: 返信はしたが閉じられなかった数 */
export const ThreadPostNoticeSchema = record({
  kind: v.literal("thread-post"),
  id: nonEmptyText(),
  pr: intAtLeast(1),
  replies: intAtLeast(0),
  closes: intAtLeast(0),
});

export type ThreadPostNotice = v.InferOutput<typeof ThreadPostNoticeSchema>;

export function threadPostText(
  { pr, replies, closes }: ThreadPostNotice,
  repository: string,
): string {
  const link = `<https://github.com/${repository}/pull/${pr}|${repository} #${pr}>`;
  return [
    `⚠️ ${link} のレビューのスレッドに、第三者役の判定を書けませんでした（返信できない: ${replies} 件・閉じられない: ${closes} 件）`,
    "スレッドは開いたままです。App の権限を確かめてください（返信は Pull requests、閉じるのは Contents の書き込みも要る）: docs/runbooks/setup.md",
  ].join("\n");
}
