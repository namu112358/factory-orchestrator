import { loginKey } from "./person.ts";
import { DEFAULT_LIMITS, type Limits } from "./ports.ts";
import type { IssueState } from "./types.ts";

/**
 * plan の見直しの答えから関門の番を作るとき、ほかの欄の埋め草にする（core/plan.ts の gateState・src/director-plan.ts）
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
 * implement は、実装・直し・見直しの回と、レビューと CI を待つ PR のある Issue。
 * 種類を分けて数えるのは、limits.refinePerOwner があるときだけ（無ければ 1 つの枠）
 */
export type SlotKind = "refine" | "implement";

export const slotKindOf = (state: IssueState): SlotKind =>
  state.work === "refine" ? "refine" : "implement";

/**
 * 作業中の Issue は、その回を起動したときの持ち主、待ちの番の Issue は、今の持ち主（指揮の台帳。core/person.ts）。
 * 持ち主の分からない Issue（null か無し）は、まとめて 1 人として数える
 */
export type Owners = ReadonlyMap<number, string | null>;

const NO_OWNERS: Owners = new Map();

/** Approve 待ち（外の番で passed）は枠を使わない。人ごとの枠も全体の枠も、同じ数え方 */
export const occupiesSlot = (state: IssueState): boolean =>
  state.turn === "ai" || (state.turn === "outside" && !state.passed);

/** 分からなければ空の文字 */
const ownerKey = (owners: Owners, issue: number): string => {
  const owner = owners.get(issue);
  return owner === null || owner === undefined ? "" : loginKey(owner);
};

function byWaitingOrder(a: IssueState, b: IssueState): number {
  const at = a.waitingSince ?? Number.MAX_SAFE_INTEGER;
  const bt = b.waitingSince ?? Number.MAX_SAFE_INTEGER;
  return at === bt ? a.issue - b.issue : at - bt;
}

/** レビューの起こし直しも plan の gateWork が fix にするので、直しの待ちと一緒に先に見る */
function byStartOrder(a: IssueState, b: IssueState): number {
  const af = a.work === "fix" ? 0 : 1;
  const bf = b.work === "fix" ? 0 : 1;
  return af === bf ? byWaitingOrder(a, b) : af - bf;
}

const slotKey = (owner: string, kind: SlotKind, limits: Limits): string =>
  limits.refinePerOwner === undefined ? owner : `${kind}:${owner}`;

const perOwnerOf = (kind: SlotKind, limits: Limits): number =>
  kind === "refine" && limits.refinePerOwner !== undefined
    ? limits.refinePerOwner
    : limits.perOwner;

/** 全体は種類を合わせて数える */
function busy(states: readonly IssueState[], owners: Owners, limits: Limits) {
  const byOwner = new Map<string, number>();
  let total = 0;
  for (const state of states.filter(occupiesSlot)) {
    const key = slotKey(ownerKey(owners, state.issue), slotKindOf(state), limits);
    byOwner.set(key, (byOwner.get(key) ?? 0) + 1);
    total++;
  }
  return { byOwner, total };
}

/**
 * 1 人の枠が埋まっても、ほかの人の Issue は選ぶ。直しの待ちが先に枠を取るだけで、枠の数え方は変えない。
 * 種類を分けるときは、実装の枠が埋まっていても、リファインメントの枠が空いていればリファインメントの待ちを選ぶ（逆も同じ）
 */
export function selectToStart(
  states: readonly IssueState[],
  owners: Owners = NO_OWNERS,
  limits: Limits = DEFAULT_LIMITS,
): number[] {
  const counted = busy(states, owners, limits);
  let total = counted.total;
  const chosen: number[] = [];
  for (const state of states.filter((s) => s.turn === "waiting").toSorted(byStartOrder)) {
    if (limits.total !== null && total >= limits.total) break;
    const kind = slotKindOf(state);
    const key = slotKey(ownerKey(owners, state.issue), kind, limits);
    const mine = counted.byOwner.get(key) ?? 0;
    if (mine >= perOwnerOf(kind, limits)) continue;
    counted.byOwner.set(key, mine + 1);
    total++;
    chosen.push(state.issue);
  }
  return chosen;
}
