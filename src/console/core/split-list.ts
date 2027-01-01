/** 認めるのを待つ分割の案の一覧: 出すかと、今の段階（docs/design/console.md の「分割の案を認める」） */
import type { IssueSnapshot } from "../../flow/core/issue-snapshot.ts";
import { humanHeld, labelFlags } from "../../flow/core/labels.ts";
import type { Phase } from "../../flow/core/types.ts";
import type { Review } from "./standing.ts";

/** 積んだ頼みが手を取るまで、作っている途中と見る長さ。受け手があきらめた後も、押し直せないままにしない */
const REQUEST_SHOWN_MS = 5 * 60_000;

export type SplitFacts = {
  issue: number;
  proposed_at: number;
  approved_at: number | null;
  lease_until: number;
  /** 管理画面から認めた、いちばん新しい頼みを置いた時刻 */
  requested_at: number | null;
};

type Kept = { snapshot: IssueSnapshot; readAt: number } | null;

type Standing = { phase: Phase | null; labels: readonly string[] | null };
const UNKNOWN: Standing = { phase: null, labels: null };

/** 控えに無い Issue は閉じている。控えが案より古ければ、分からない */
function keptStanding(row: SplitFacts, kept: Kept): Standing {
  if (kept === null || kept.readAt <= row.proposed_at) return UNKNOWN;
  const listed = kept.snapshot.issues.find((i) => i.issue === row.issue);
  return listed ?? { phase: "done", labels: null };
}

/** 案の後の控えに、控えより後の見直し（時刻の順）を重ねた、今の Issue */
function standingAt(row: SplitFacts, kept: Kept, reviews: readonly Review[]): Standing {
  const since = Math.max(row.proposed_at, kept?.readAt ?? 0);
  const last = reviews.findLast((r) => r.at > since);
  const before = keptStanding(row, kept);
  return last === undefined ? before : { ...before, phase: last.phase };
}

/** 認めれば進む案か。分からないときは出し、最後の判定は受け手（src/dispatch/split-issue.ts）に任せる */
export function listable(row: SplitFacts, kept: Kept, reviews: readonly Review[]): boolean {
  const { phase, labels } = standingAt(row, kept, reviews);
  if (phase === "done") return false;
  // 作り始めた後の続きは、答え待ちでなくても作れる
  if (row.approved_at !== null || phase === "human-wait") return true;
  // 答え待ちに next:human を足すと human-driven になるが、受け手はそれでも作る
  if (phase !== null && phase !== "human-driven") return false;
  return labels === null || humanHeld(labelFlags(labels));
}

type SplitStage = "waiting" | "building" | "stopped";

export function stageOf(row: SplitFacts, now: number): SplitStage {
  const requested = row.requested_at !== null && now - row.requested_at < REQUEST_SHOWN_MS;
  if (row.lease_until > now || requested) return "building";
  return row.approved_at === null ? "waiting" : "stopped";
}
