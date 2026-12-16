import { loginKey } from "./person.ts";
import { DEFAULT_LIMITS, type Limits } from "./ports.ts";
import { START_DEADLINE_MS } from "./rules.ts";
import { fireAction, moved, NOT_PASSED, unchanged } from "./step.ts";
import type { Action, IssueState, Step } from "./types.ts";

/**
 * 枠の種類（Issue #204）。refine: リファインメントの回が動いている・待っている Issue・implement: 実装・直し・見直しの回と、
 * レビューと CI を待つ PR のある Issue。種類を分けて数えるのは、limits.refinePerOwner があるときだけ（無ければ 1 つの枠）
 */
export type SlotKind = "refine" | "implement";

/** Issue の枠の種類（次に起動する仕事・動いている仕事が refine ならリファインメントの枠） */
export const slotKindOf = (state: IssueState): SlotKind =>
  state.work === "refine" ? "refine" : "implement";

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
export const occupiesSlot = (state: IssueState): boolean =>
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

/** 種類を分けるとき、持ち主の鍵に種類を付ける（分けないときは持ち主の鍵のまま） */
const slotKey = (owner: string, kind: SlotKind, limits: Limits): string =>
  limits.refinePerOwner === undefined ? owner : `${kind}:${owner}`;

/** その種類の人ごとの上限（種類を分けないときは perOwner） */
const perOwnerOf = (kind: SlotKind, limits: Limits): number =>
  kind === "refine" && limits.refinePerOwner !== undefined
    ? limits.refinePerOwner
    : limits.perOwner;

/** 作業中の Issue の数（持ち主ごと（種類を分けるときは種類と持ち主ごと）と、全体。全体は種類を合わせて数える） */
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
 * 持ち主 owner の空きの数。人ごとの上限（limits.perOwner）から、その人の作業中の数を引いたもの。全体の上限（limits.total）が
 * あれば、全体の空きより多くしない（0 未満にしない）。limits.refinePerOwner があれば、種類（kind）の枠で数える
 */
export function openSlots(
  states: readonly IssueState[],
  owner: string | null = null,
  owners: Owners = NO_OWNERS,
  limits: Limits = DEFAULT_LIMITS,
  kind: SlotKind = "implement",
): number {
  const counted = busy(states, owners, limits);
  const key = slotKey(owner === null ? "" : loginKey(owner), kind, limits);
  const mine = perOwnerOf(kind, limits) - (counted.byOwner.get(key) ?? 0);
  const all = limits.total === null ? mine : limits.total - counted.total;
  return Math.max(0, Math.min(mine, all));
}

/**
 * 着手させる Issue の番号。待ちの番の Issue を、待ち始めた順（同じなら番号の小さい順）に見て、その持ち主に空きがあり、
 * 全体の上限にも達していなければ選ぶ（1 人の枠が埋まっても、ほかの人の Issue は選ぶ）。
 * limits.refinePerOwner があれば、リファインメントと実装の枠を分けて数える（Issue #204。実装の枠が埋まっていても、
 * リファインメントの枠が空いていればリファインメントの待ちを選ぶ。逆も同じ。待ちの順は種類の中で保つ）
 */
export function selectToStart(
  states: readonly IssueState[],
  owners: Owners = NO_OWNERS,
  limits: Limits = DEFAULT_LIMITS,
): number[] {
  const counted = busy(states, owners, limits);
  let total = counted.total;
  const chosen: number[] = [];
  for (const state of states.filter((s) => s.turn === "waiting").toSorted(byWaitingOrder)) {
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

/**
 * 待ちの番の Issue を AI の番にする（回の番号を 1 つ上げ、着手までの期限を付け、Routine の起動を頼む）。待ちの番でなければ何もしない。
 * 起動する仕事は、台帳の次の仕事（work。リファインメントか実装）。前の決まりでは、リファインメントも実装も、同じ枠（人ごとの作業中の上限）を分け合う。
 * 新しく着手するので、直しの回数（fixes）を 0 に戻す。
 */
export function startWork(state: IssueState, now: number): Step {
  if (state.turn !== "waiting") return unchanged(state);
  const run = state.run + 1;
  return moved(
    state,
    {
      turn: "ai",
      run,
      claimed: false,
      deadline: now + START_DEADLINE_MS,
      waitingSince: null,
      fixes: 0,
      ...NOT_PASSED,
    },
    [fireAction(state.issue, run, state.work)],
  );
}

/** 関門。選んだ Issue を AI の番にした、すべての Issue の次の状態と、することを返す（並びは受け取った順のまま） */
export function admit(
  states: readonly IssueState[],
  now: number,
  owners: Owners = NO_OWNERS,
  limits: Limits = DEFAULT_LIMITS,
): { states: IssueState[]; actions: Action[] } {
  const chosen = new Set(selectToStart(states, owners, limits));
  const steps = states.map((state) =>
    chosen.has(state.issue) ? startWork(state, now) : unchanged(state),
  );
  return { states: steps.map((s) => s.state), actions: steps.flatMap((s) => s.actions) };
}
