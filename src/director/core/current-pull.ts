import type { ObservedPull } from "../../github/core/observe.ts";

type Run = { run: number; madePr: number | null };

type Bind = { type: "bind-pr"; issue: number; run: number; pr: number };

type Current = { pull: ObservedPull | null; actions: Bind[] };

const NONE: Current = { pull: null, actions: [] };

/** PR を作って終えた回がある: 最後の回（lastMade）だけで決める。番号が未記録なら、ほかの回に結ばれていない開いた PR を結ぶ */
function madePull(issue: number, made: readonly Run[], lastMade: Run, seen: ObservedPull): Current {
  if (lastMade.madePr === seen.number) return { pull: seen, actions: [] };
  const boundElsewhere = made.some((r) => r !== lastMade && r.madePr === seen.number);
  if (lastMade.madePr !== null || seen.state !== "open" || boundElsewhere) return NONE;
  return {
    pull: seen,
    actions: [{ type: "bind-pr", issue, run: lastMade.run, pr: seen.number }],
  };
}

/**
 * 見えている PR（seen）を、この Issue の今の PR とするか。made: PR を作って終えた回（古い順）。mine: AI が進める PR（drivenByAi）。
 * PR を作った回が無くても、AI の実装の回があれば、開いた PR を今の PR とする（回が PR を作って、まだ終わりを知らせていない）
 */
export function currentPull(o: {
  issue: number;
  made: readonly Run[];
  mine: boolean;
  seen: ObservedPull | null;
}): Current {
  const { issue, made, mine, seen } = o;
  if (seen === null) return NONE;
  const lastMade = made.at(-1);
  if (lastMade !== undefined) return madePull(issue, made, lastMade, seen);
  return seen.state === "open" && mine ? { pull: seen, actions: [] } : NONE;
}
