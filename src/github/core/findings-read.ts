import type { Naming } from "../../repository/core/naming.ts";
import { type PullRow, readChecks, type Reads } from "./observe.ts";

/**
 * 返信の無い指摘を読むか。AI の回が作った開いた PR で、頭の commit の CI・レビューの合否・付くはずの門のチェックが終わっている
 * （落ちたものも）ときだけ。途中で読むと、これから付く指摘を落とした数を残す
 */
export function needsFindingsRead(
  { checks, knownGates }: Reads,
  { state, number, draft }: PullRow,
  naming: Naming,
  aiPull: (pr: number) => boolean = () => false,
): boolean {
  if (checks === undefined) return false;
  if (state !== "open" || !aiPull(number)) return false;
  const { unfinished, gateMissing } = readChecks(checks, naming, knownGates, draft);
  return !unfinished && gateMissing.length === 0;
}
