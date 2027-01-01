import type { Limits, OwnLimits, Slot } from "./api.ts";
import type { RepositoryStatus, Standing } from "./status-api.ts";
import { WORKS } from "./works.ts";

/** null は、分からない（控えか、数の設定をまだ読めていない） */
type Count = number | null;

export type Lane = { kind: Slot; title: string; used: Count; limit: Count; free: Count };

export type Slots = {
  /** 「動かし方と枠」の 3 つの仕事と同じ順 */
  lanes: Lane[];
  used: Count;
  limit: Count;
  free: Count;
  /** 空きが null なのは、全体の上限がまだ伝わっていないから（待てば分かる） */
  checking: boolean;
  /** すべての仕事と人を合わせた上限（無ければ null） */
  total: number | null;
  /** 自分のほかに動いている人と、その数 */
  others: [name: string, count: number][];
};

/** GitHub のログイン名は、大文字と小文字を区別しない */
export const isMine = ({ owner }: Pick<Standing, "owner">, me: string): boolean =>
  owner?.toLowerCase() === me.toLowerCase();

const sum = (counts: readonly Count[]): Count =>
  counts.reduce<Count>((all, n) => (all === null || n === null ? null : all + n), 0);

const atMost = (count: Count, most: number): Count =>
  count === null ? null : Math.max(0, Math.min(count, most));

type Given = {
  status: RepositoryStatus;
  me: string;
  limits: Limits | undefined;
  own: OwnLimits | undefined;
};

/**
 * 自分の数を選んでいれば自分の数、無ければ既定。自分の数を読めないうちは、既定で動いているとも言えない。
 * 既定と一緒に届く全体の上限を読めないうちは、自分の数だけで空きを言うと多く見せる
 */
function limitsOf({ status, limits, own }: Given): (kind: Slot) => Count {
  const named = (row: { repository: string }) => row.repository === status.repository;
  if (limits === undefined || own === undefined) return () => null;
  const shared = limits.repositories.find(named)?.limits;
  const mine = own.repositories.find(named)?.limits;
  return (kind) => mine?.[kind] ?? shared?.[kind] ?? null;
}

/** ログインした人の枠。使っている数の数え方は「動かし方と枠」の画面と同じ（API の slot） */
export function slotsOf(given: Given): Slots {
  const { status, me, limits, own } = given;
  const running = status.issues.filter((issue) => issue.slot !== null);
  const mine = running.filter((issue) => isMine(issue, me));
  const people = Map.groupBy(
    running.filter((issue) => !isMine(issue, me)),
    (issue) => issue.owner ?? "担当者なし",
  );
  const total = limits?.total ?? null;
  const left = total === null ? Infinity : total - running.length;
  const known = status.read_at !== null;
  const checking = known && own !== undefined && limits?.total_known === false;
  const limitOf = limitsOf(given);
  const lanes = WORKS.map(({ kind, title }): Lane => {
    const used = known ? mine.filter((issue) => issue.slot === kind).length : null;
    const limit = limitOf(kind);
    const free = checking || used === null || limit === null ? null : atMost(limit - used, left);
    return { kind, title, used, limit, free };
  });
  return {
    lanes,
    used: known ? mine.length : null,
    limit: sum(lanes.map((lane) => lane.limit)),
    free: atMost(sum(lanes.map((lane) => lane.free)), left),
    checking,
    total,
    others: [...people].map(([name, issues]) => [name, issues.length]),
  };
}
