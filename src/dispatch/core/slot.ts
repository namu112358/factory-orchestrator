import type { IssueState, RefineLane } from "../../flow/core/types.ts";

/**
 * implement は、実装・直し・見直しの回と、レビューと CI を待つ PR のある Issue。
 * 種類を分けて数えるのは、limits.refinePerOwner があるときだけ（無ければ 1 つの枠）
 */
export type SlotKind = `refine-${RefineLane}` | "implement";

export const slotKindOf = (state: Pick<IssueState, "work" | "lane">): SlotKind =>
  state.work === "refine" ? `refine-${state.lane ?? "priority"}` : "implement";

/**
 * 作業中の Issue は、その回を起動したときの持ち主、待ちの番の Issue は、今の持ち主（オーケストレーターの台帳。core/person.ts）。
 * 持ち主の分からない Issue（null か無し）は、まとめて 1 人として数える
 */
export type Owners = ReadonlyMap<number, string | null>;

/** Approve 待ち・次の衝突の直しまで空けている間・PR の next:human で止めている間（外の番で passed）は枠を使わない。人ごとの枠も全体の枠も、同じ数え方 */
export const occupiesSlot = (state: IssueState): boolean =>
  state.turn === "ai" || (state.turn === "outside" && !state.passed);
