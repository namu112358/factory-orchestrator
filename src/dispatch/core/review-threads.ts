/** 未解決のレビューのスレッドから、第三者役の判定の対象を選ぶ（docs/design/worker.md の「判定の要るレビューのスレッド」） */
import type { ReviewThread, ThreadsPage } from "../../github/core/review-threads.ts";
import { present } from "../../github/core/schema.ts";

/**
 * 書き込みの権限を聞く、返信した人（小文字）。bot は聞かない（オーケストレーターの App の返信は第三者役のもの。自動の回の返信は、
 * 起動した人の名前で付く）
 */
export const repliersOf = (threads: readonly ReviewThread[]): string[] => [
  ...new Set(
    threads
      .flatMap((t) => t.replies.map((r) => r.author))
      .filter(present)
      .map((login) => login.toLowerCase()),
  ),
];

/**
 * 返信してからこの間は対象にしない。別のきっかけ（検査の終わりなど）で読んだときに、push の前の頭で対象にしないため。
 * 頼みの遅れ（REVIEW_THREADS_DELAY_SECONDS）より短くするのは、時計のずれで、返信のきっかけの頼みまで飛ばさないため
 */
const REPLY_SETTLE_MS = 4 * 60_000;

/** lastReply: 数える返信のうち最後のものの ID。無ければ NO_REPLY */
export type ThreadTarget = { thread: string; lastReply: number };

/** D1 の一意の列に入れるので null にしない（SQLite は NULL どうしを別のものとみなし、同じ対象が 2 度入る） */
export const NO_REPLY = 0;

/** 数える返信（書き込みの権限のある人のもの）のうち、最後のもの */
const lastCounted = ({ replies }: ReviewThread, writers: ReadonlySet<string>) =>
  replies.findLast((r) => r.author !== null && writers.has(r.author.toLowerCase()));

export const lastReplyOf = (thread: ReviewThread, writers: ReadonlySet<string>): number =>
  lastCounted(thread, writers)?.id ?? NO_REPLY;

/**
 * 判定の対象。writers は、書き込みの権限のある人（小文字）。ほかの人の返信は、無いものとして扱う。
 * passed: 頭の commit で、門のチェックが全部通ったか
 */
export function threadTargets(
  { draft, threads }: Pick<ThreadsPage, "draft" | "threads">,
  { writers, passed, now }: { writers: ReadonlySet<string>; passed: boolean; now: number },
): ThreadTarget[] {
  if (draft && !passed) return [];
  return threads.flatMap((thread) => {
    const last = lastCounted(thread, writers);
    const due = last === undefined ? passed : last.at + REPLY_SETTLE_MS <= now;
    return due ? [{ thread: thread.id, lastReply: last?.id ?? NO_REPLY }] : [];
  });
}
