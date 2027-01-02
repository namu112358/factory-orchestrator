/** 整えの回が、答えを出すだけの Issue を調査に回す頼み（/done の research）を受けるか。決まりは docs/design/director.md の「調査に自動で回す」 */
import type { AutoLine } from "../../flow/core/flow.ts";
import { labelFlags } from "../../flow/core/labels.ts";
import type { Job } from "../../flow/core/types.ts";

type Runs = readonly { run: number; job: Job }[];

/** 自動で調査に回せるか。1 つの Issue で 1 度だけなので、閉じる前の回と、人が頼んだ調査も数える */
export const canAutoResearch = (line: AutoLine, runs: Runs): boolean =>
  line === "wide" && !runs.some((r) => r.job === "research");

/**
 * 見直しのたびに決める頼みの扱い。research: 調査を始める（待つ）・human: 条件が外れたので人に渡す・drop: 頼みを消すだけ
 * （調査が始まった・閉じた・PR ができた・人が合図か next:human を付けたので、それに従う）
 */
export function researchAskOf(
  asked: number,
  seen: { open: boolean; pull: unknown; labels: readonly string[] },
  { line, runs }: { line: AutoLine; runs: Runs },
): "research" | "human" | "drop" {
  const f = labelFlags(seen.labels);
  const decided = [f.research, f.refine, f.implement, f.human].some(Boolean);
  const moved = runs.at(-1)?.run !== asked || !seen.open || seen.pull !== null;
  if (decided || moved) return "drop";
  return canAutoResearch(line, runs) ? "research" : "human";
}
