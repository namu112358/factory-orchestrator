import { loginKey } from "./person.ts";
import { DEFAULT_LIMITS, type Limits } from "./ports.ts";
import type { IssueState } from "./types.ts";

/**
 * 関門で数える番の、始めの形（人の番・期限なし・回 0）。plan の見直しの答えから関門の番を作るとき、ほかの欄の埋め草にする
 * （core/plan.ts の gateState・src/director-plan.ts）
 */
export function initialState(issue: number): IssueState {
  return {
    issue,
    turn: "human",
    deadline: null,
    expired: 0,
    stalled: 0,
    run: 0,
    claimed: false,
    waitingSince: null,
    work: "implement",
    fixes: 0,
    ciSha: null,
    reviewSha: null,
    passed: false,
    expiredHuman: false,
  };
}

/**
 * Issue ごとの回の持ち主（ログイン名。分からなければ null か無し）。作業中の Issue は、その回を起動したときの持ち主、
 * 待ちの番の Issue は、今の持ち主（指揮の台帳。core/person.ts）。持ち主の分からない Issue は、まとめて 1 人として数える
 */
export type Owners = ReadonlyMap<number, string | null>;

const NO_OWNERS: Owners = new Map();

/**
 * 枠を使う Issue（作業中）。AI の番と、Approve 待ちでない外の番（レビューと CI を待つ PR）。Approve 待ち（外の番で passed。
 * Issue #122）・人の番・待ちの番・終わりの番は数えない。人ごとの枠も全体の枠も、同じ数え方（Issue #125）
 */
const occupiesSlot = (state: IssueState): boolean =>
  state.turn === "ai" || (state.turn === "outside" && !state.passed);

/** 数えるときの持ち主の鍵（大文字と小文字をそろえる。分からなければ空の文字） */
const ownerKey = (owners: Owners, issue: number): string => {
  const owner = owners.get(issue);
  return owner === null || owner === undefined ? "" : loginKey(owner);
};

function byWaitingOrder(a: IssueState, b: IssueState): number {
  const at = a.waitingSince ?? Number.MAX_SAFE_INTEGER;
  const bt = b.waitingSince ?? Number.MAX_SAFE_INTEGER;
  return at === bt ? a.issue - b.issue : at - bt;
}

/** 作業中の Issue の数（持ち主ごとと、全体） */
function busy(states: readonly IssueState[], owners: Owners) {
  const byOwner = new Map<string, number>();
  let total = 0;
  for (const state of states.filter(occupiesSlot)) {
    const key = ownerKey(owners, state.issue);
    byOwner.set(key, (byOwner.get(key) ?? 0) + 1);
    total++;
  }
  return { byOwner, total };
}

/**
 * 着手させる Issue の番号。待ちの番の Issue を、待ち始めた順（同じなら番号の小さい順）に見て、その持ち主に空きがあり、
 * 全体の上限にも達していなければ選ぶ（1 人の枠が埋まっても、ほかの人の Issue は選ぶ）
 */
export function selectToStart(
  states: readonly IssueState[],
  owners: Owners = NO_OWNERS,
  limits: Limits = DEFAULT_LIMITS,
): number[] {
  const counted = busy(states, owners);
  let total = counted.total;
  const chosen: number[] = [];
  for (const state of states.filter((s) => s.turn === "waiting").toSorted(byWaitingOrder)) {
    if (limits.total !== null && total >= limits.total) break;
    const key = ownerKey(owners, state.issue);
    const mine = counted.byOwner.get(key) ?? 0;
    if (mine >= limits.perOwner) continue;
    counted.byOwner.set(key, mine + 1);
    total++;
    chosen.push(state.issue);
  }
  return chosen;
}
