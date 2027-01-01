import { type HookNotice, hookText } from "./hook-notice.ts";
import { type JudgeNotice, judgeText } from "./judge-notice.ts";
import { type ThreadPostNotice, threadPostText } from "./thread-post-notice.ts";
import {
  concludedCount,
  type ThreadReviewNotice,
  threadReviewText,
} from "./thread-review-notice.ts";

export type WatchNotice = JudgeNotice | ThreadPostNotice | ThreadReviewNotice | HookNotice;

export function watchContent(
  notice: WatchNotice,
  repository: string,
): { count: number; text: string } {
  if (notice.kind === "judge")
    return { count: notice.pulls.length, text: judgeText(notice, repository) };
  if (notice.kind === "hooks") return { count: notice.runs, text: hookText(notice, repository) };
  if (notice.kind === "thread-review") {
    const count = concludedCount(notice.closed) + concludedCount(notice.open);
    return { count, text: threadReviewText(notice, repository) };
  }
  return { count: notice.replies + notice.closes, text: threadPostText(notice, repository) };
}
