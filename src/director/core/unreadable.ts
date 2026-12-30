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

/** 消えた・移されたものは 1 回目、誤りは読み直しを使い切ったとき（maxAttempts 回目）に、もう読めないと見る */
function givenUp({ outcome, attempts }: FailedRead, maxAttempts: number): boolean {
  if (outcome === "not-found") return true;
  return outcome === "failed" && attempts >= maxAttempts;
}

/**
 * まだ外していない待ちが、もう読めないと見たら外す。ほかの Issue も読めていないなら、GitHub 全体の障害かもしれないので
 * 外さない（待ちを次々に起こして、読みと並びを乱さないため）
 */
export function leavesQueue(read: FailedRead, maxAttempts: number): boolean {
  const queued = read.turn === "waiting" && !read.marked;
  return queued && read.readOk && givenUp(read, maxAttempts);
}
