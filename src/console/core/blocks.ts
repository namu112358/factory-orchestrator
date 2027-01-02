/** 前提の Issue が、何件を待たせているか（docs/design/console.md の「カンバン」） */
import type { SnapshotIssue } from "../../flow/core/issue-snapshot.ts";

/** 開いている前提の Issue と、それが片付くのを直接か間接に待っている Issue */
type Block = {
  issue: number;
  /** 控えに無ければ null */
  title: string | null;
  waiting: number[];
};

/** 前提の番号から、それを直接待っている Issue を引く表。閉じたと分かった前提は入れない */
function waitersOf(
  open: readonly SnapshotIssue[],
  closed: ReadonlySet<number>,
): Map<number, number[]> {
  const found = new Map<number, number[]>();
  for (const { issue, blockers } of open) {
    for (const blocker of new Set(blockers?.issues)) {
      if (!closed.has(blocker)) found.set(blocker, [...(found.get(blocker) ?? []), issue]);
    }
  }
  return found;
}

/** 前提が輪になっていても、同じ Issue は 1 度しか辿らず、自分は数えない */
function waitingFor(blocker: number, waiters: ReadonlyMap<number, readonly number[]>): number[] {
  const seen = new Set([blocker]);
  // Set は、回している間に足したものも順に回る
  for (const issue of seen) {
    for (const waiter of waiters.get(issue) ?? []) seen.add(waiter);
  }
  seen.delete(blocker);
  return [...seen].toSorted((a, b) => a - b);
}

/** 前の版の控え・読めなかった・別のリポジトリにある、のどれでも、番号の分からない前提がある */
export const isUnknown = ({ blockers }: Pick<SnapshotIssue, "blockers">): boolean =>
  blockers === null || blockers.issues === null || blockers.issues.length < blockers.count;

/** open: 開いている Issue。closed: 控えの後に閉じたと分かった Issue（控えに無いだけの番号は、開いているものとする） */
export function blocksOf(
  open: readonly SnapshotIssue[],
  closed: ReadonlySet<number>,
): { blocks: Block[]; unknown: number[] } {
  const titles = new Map(open.map(({ issue, title }) => [issue, title]));
  const waiters = waitersOf(open, closed);
  const blocks = [...waiters.keys()]
    .map((issue) => ({
      issue,
      title: titles.get(issue) ?? null,
      waiting: waitingFor(issue, waiters),
    }))
    // 自分だけを待つ輪は、だれも待たせていない
    .filter(({ waiting }) => waiting.length > 0)
    .toSorted((a, b) => b.waiting.length - a.waiting.length || a.issue - b.issue);
  return { blocks, unknown: open.filter(isUnknown).map(({ issue }) => issue) };
}
