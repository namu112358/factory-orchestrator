import { readState, toStored, TURN_OF, type StoredState } from "../../src/core/phase.ts";
import { initialState } from "../../src/core/turn.ts";
import type { HoldReason, IssueState, Phase } from "../../src/core/types.ts";

/**
 * テストで状態を書く形。前の形の印（claimed・passed・expiredHuman）でも、名前のある状態（phase・hold）でも書ける。
 * 印で書いた状態は、指揮が前の形の台帳の行を読み替えるのと同じ関数（core/phase.ts の readState）で、名前のある状態にする
 */
export type StateInput = Partial<Omit<StoredState, "phase" | "hold">> & {
  phase?: Phase;
  hold?: HoldReason;
};

/** Issue issue の状態を、まだ番を持たない状態に o を重ねて作る */
export function stateOf(issue: number, o: StateInput = {}): IssueState {
  const row = { ...toStored(initialState(issue)), phase: null, hold: null, ...o };
  if (o.phase === undefined) return readState(row);
  // 名前で書いた状態は、番と前の形の印も名前に合わせる（合わない行は、前の版が書いた行として読み直されるため）
  return readState({
    ...row,
    turn: TURN_OF[o.phase],
    claimed: o.phase === "working",
    passed: o.phase === "approval",
    expiredHuman: o.phase === "human" && o.hold === "expired",
  });
}

/** 状態を、前の形の印（claimed・passed・expiredHuman）も持つ平らな形で見る（確かめを前の形のまま書くため） */
export const view = toStored;

/** 状態 base に o を重ねた状態（前の形の印で書いた o も、名前のある状態に読み替える） */
export function restate(base: IssueState, o: StateInput): IssueState {
  return stateOf(base.issue, { ...view(base), phase: undefined, hold: undefined, ...o });
}
