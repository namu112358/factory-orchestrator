/** 整えの回が、答えを出すだけの Issue を調査に回す頼み（/done の research）を受けるか。決まりは docs/design/director.md の「調査に自動で回す」 */
import type { AutoLine } from "../../flow/core/flow.ts";
import { labelFlags } from "../../flow/core/labels.ts";

/** line: 自動で進める上限・done: この Issue を、前に自動で調査に回した（閉じる前も。人が頼んだ調査は数えない） */
type Limits = { line: AutoLine; done: boolean };

export const canAutoResearch = ({ line, done }: Limits): boolean => line === "wide" && !done;

/**
 * 見直しのたびに決める頼みの扱い。research: 調査を始める（待つ）・started: もう始めた（頼みの後に回がある。人の合図なら、その前に
 * drop になる）・human: 条件が外れたので人に渡す・drop: 頼みを消すだけ（閉じた・PR ができた・人が合図か next:human を付けた）
 */
export function researchAskOf(
  asked: number,
  seen: { open: boolean; pull: unknown; labels: readonly string[] },
  { lastRun, ...limits }: Limits & { lastRun: number },
): "research" | "started" | "human" | "drop" {
  if (lastRun !== asked) return "started";
  const f = labelFlags(seen.labels);
  const decided = [f.research, f.refine, f.implement, f.human].some(Boolean);
  if (decided || !seen.open || seen.pull !== null) return "drop";
  return canAutoResearch(limits) ? "research" : "human";
}
