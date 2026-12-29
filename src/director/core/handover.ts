import { AI_DEADLINE_MS, HANDOVER_GRACE_MS } from "../../flow/core/rules.ts";
import type { RunEnd } from "../../flow/core/types.ts";

type Run = {
  run: number;
  job: string;
  requestedAt: number;
  claimedAt: number | null;
  aliveAt: number | null;
  end: RunEnd | null;
  endedAt: number | null;
  madePr: number | null;
};

type Taken =
  | { type: "end-run"; issue: number; run: number; end: "pr-created"; at: number }
  | { type: "bind-pr"; issue: number; run: number; pr: number };

type Head = { pr: number; firstSeenAt: number };

/** その PR を初めて見た時刻（頭の commit をまだ覚えていなければ、今） */
function firstSeenAt(heads: readonly Head[], pr: number, now: number): number {
  const seen = heads.filter((h) => h.pr === pr).map((h) => h.firstSeenAt);
  return seen.length === 0 ? now : Math.min(...seen);
}

/**
 * PR を開いた実装の回が、まだ終わりを知らせない間は、PR をその回に任せる（直しも Ready もしない。holdingDue まで）。
 * その回が着手した後に初めて見た PR なら、見てから HANDOVER_GRACE_MS で自動で引き取る: 回を pr-created で終えて PR を結ぶ
 * （expired で終えると、plan.ts の 6. が実装を出し直す）。終えた回は /owner で stale になり、その後の push は断られる。
 * 猶予を push や生存の知らせで延ばさないのは、任せている間は、衝突など回に届かない事実を読んでも動かないから。
 * 着手の前からある PR（出し直した実装の回）は、PR を作る回ではないので、取った・最後の生存から AI_DEADLINE_MS 任せる。
 * 引き取るときは run を書き換える（同じ見直しの後の決まりが、終えた回として読む）
 */
export function handover(o: {
  issue: number;
  run: Run | null;
  pr: number | null;
  heads: readonly Head[];
  now: number;
}): { holdingDue: number | null; actions: Taken[] } {
  const { issue, run: r, pr, now } = o;
  if (r === null || pr === null || r.end !== null || r.job !== "implement") {
    return { holdingDue: null, actions: [] };
  }
  const seenAt = firstSeenAt(o.heads, pr, now);
  const startedAt = r.claimedAt ?? r.requestedAt;
  if (seenAt < startedAt) {
    const due = Math.max(startedAt, r.aliveAt ?? 0) + AI_DEADLINE_MS;
    return { holdingDue: now < due ? due : null, actions: [] };
  }
  const at = seenAt + HANDOVER_GRACE_MS;
  if (now < at) return { holdingDue: at, actions: [] };
  r.end = "pr-created";
  r.endedAt = at;
  r.madePr = pr;
  return {
    holdingDue: null,
    actions: [
      { type: "end-run", issue, run: r.run, end: "pr-created", at },
      { type: "bind-pr", issue, run: r.run, pr },
    ],
  };
}
