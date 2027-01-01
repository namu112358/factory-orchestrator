/**
 * 離れていた人が戻った後、たまった Approve 待ちの PR を入れる順と、次に入れる 1 本（Issue #2308）
 */
import { overlapHolds } from "./overlap.ts";

/** files: 変更ファイルの全部。below: 積んだ相手の PR（渡した中に無ければ、無いのと同じ） */
export type OrderedPull = { pr: number; files: readonly string[]; below: number | null };

/** apart: どれとも重ならない PR。groups: 重なりでつながる PR の組。どちらも入れる順 */
type MergeOrder = { apart: number[]; groups: number[][] };

/** 積んだ PR は下の PR の中身を含むので、ファイルが重ならなくても同じ組にする（分けると、下より先に並ぶ） */
const linked = (a: OrderedPull, b: OrderedPull): boolean =>
  a.below === b.pr || b.below === a.pr || overlapHolds(a.files, b.files, null);

/** first につながる PR を left から抜き、1 つの組にする。足した PR につながるものも、続けて足す */
function takeGroup(first: OrderedPull, left: Set<OrderedPull>): OrderedPull[] {
  const group = [first];
  for (const member of group) {
    const more = [...left].filter((p) => linked(member, p));
    for (const p of more) left.delete(p);
    group.push(...more);
  }
  return group;
}

function grouped(pulls: readonly OrderedPull[]): OrderedPull[][] {
  const left = new Set(pulls);
  return pulls.flatMap((first) => (left.delete(first) ? [takeGroup(first, left)] : []));
}

const bySize = (a: OrderedPull, b: OrderedPull): number =>
  a.files.length - b.files.length || a.pr - b.pr;

/** 積んだ PR は、下の PR のすぐ後。前提が輪になっている PR は、前提が無いものとする */
function inOrder(group: readonly OrderedPull[]): number[] {
  const belowOf = (p: OrderedPull) => group.find((q) => q.pr === p.below);
  const looped = (p: OrderedPull): boolean => {
    const seen = new Set<OrderedPull>();
    for (let q = belowOf(p); q !== undefined && !seen.has(q); q = belowOf(q)) seen.add(q);
    return seen.has(p);
  };
  const sorted = group.toSorted(bySize);
  const under = new Map(sorted.map((p) => [p, looped(p) ? undefined : belowOf(p)]));
  const withAbove = (p: OrderedPull): number[] => [
    p.pr,
    ...sorted.filter((q) => under.get(q) === p).flatMap(withAbove),
  ];
  return sorted.filter((p) => under.get(p) === undefined).flatMap(withAbove);
}

/** 渡す順によらず、同じ答えになる */
export function mergeOrder(pulls: readonly OrderedPull[]): MergeOrder {
  const all = grouped(pulls.toSorted(bySize));
  return {
    apart: all.flatMap((g) => (g.length === 1 ? g.map((p) => p.pr) : [])),
    groups: all.filter((g) => g.length > 1).map(inOrder),
  };
}

/** 組の中で、次に入れる 1 本でないか。fixing（衝突の直しが動いている PR）は、途中で順が替わっても先頭のままにする */
export function waitsTurn(
  { groups }: MergeOrder,
  fixing: ReadonlySet<number>,
  pr: number,
): boolean {
  const group = groups.find((g) => g.includes(pr));
  return group !== undefined && (group.find((n) => fixing.has(n)) ?? group[0]) !== pr;
}
