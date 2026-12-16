import type { TurnEvent } from "./types.ts";

/**
 * 出来事の順の決まり。Issue ごとに「最後に受けた、順に意味のある出来事の時刻」（lastAt）を持ち、
 * それより古い出来事は状態を変えずに記録だけ残す（渡し直し・送り直し・届く順の入れ替わりで、番が巻き戻らないため）。
 *
 * 順に依らない出来事（回の番号で受けるかを決めるもの）は、この決まりの外に置く:
 * - heartbeat（生存）: 期限は「今の期限」と「知らせの時刻 + 長さ」の大きいほうにするので、古い知らせが後から届いても縮まない。
 * - claim（回を取る）: 回の番号が今の回と合うときだけ受け、1 回しか受けない。
 * - ready-failed（Ready にする書き込みをあきらめた）: 頼んだ commit が今の Approve 待ちの commit と合うときだけ受ける。
 * - touch（番に関係のないラベルの付け外し）: 番を動かさないので、順を比べない（Issue #188）。
 * どれも lastAt を動かさない（Routine の知らせ・受け手の時刻は Worker の時計で、GitHub の時計と混ぜないため）。
 * 時刻が同じ出来事は古いとみなさず、届いた順に判定する。
 */
const ORDER_FREE: ReadonlySet<TurnEvent["type"]> = new Set([
  "heartbeat",
  "claim",
  "ready-failed",
  "touch",
]);

/** 出来事が順に意味を持つか（lastAt と比べるか） */
export function isOrdered(event: TurnEvent): boolean {
  return !ORDER_FREE.has(event.type);
}

/**
 * 出来事を今の lastAt と比べる。stale: 古いので状態を変えない。lastAt: 出来事を受けた後の lastAt。
 * lastAt が null（まだ順に意味のある出来事を受けていない）なら、どの出来事も古くない。
 */
export function checkOrder(
  lastAt: number | null,
  event: TurnEvent,
): { stale: boolean; lastAt: number | null } {
  if (!isOrdered(event)) return { stale: false, lastAt };
  if (lastAt !== null && event.at < lastAt) return { stale: true, lastAt };
  return { stale: false, lastAt: lastAt === null ? event.at : Math.max(lastAt, event.at) };
}
