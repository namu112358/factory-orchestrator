/** GitHub で読めない待ちを、枠の候補から外すか（docs/design/director.md の「合図と見直し」の「読めない待ち」） */
import type { Turn } from "../../flow/core/types.ts";

type FailedRead = {
  /** src/github/observe.ts の ObservedRead の outcome */
  outcome: "ok" | "not-found" | "failed" | "rate-limited" | "skipped";
  /** 続けて失敗した回数（今回も数える） */
  attempts: number;
  /** 台帳に行が無ければ null */
  turn: Turn | null;
  /** もう外してある */
  marked: boolean;
  /** 最後に外した後に、どれかの Issue を読めた */
  readOk: boolean;
};

/**
 * 消えた・移されたものは 1 回目、誤りは読み直しを使い切ったとき（maxAttempts 回目）に外す。ほかの Issue も読めていないなら、
 * GitHub 全体の障害かもしれないので外さない（待ちを次々に起こして、読みと並びを乱さないため）
 */
export function leavesQueue(read: FailedRead, maxAttempts: number): boolean {
  if (read.turn !== "waiting" || read.marked || !read.readOk) return false;
  return (
    read.outcome === "not-found" || (read.outcome === "failed" && read.attempts >= maxAttempts)
  );
}
