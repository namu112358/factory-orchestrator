import { limitFor, SLOT_KINDS } from "../../dispatch/core/owner-limits.ts";
import { DEFAULT_LIMITS, type Limits } from "../../dispatch/core/ports.ts";
import { occupiesSlot, type Owners, type SlotKind, slotKindOf } from "../../dispatch/core/slot.ts";
import { loginKey } from "../../flow/core/person.ts";
import { queueRank, urgentRank } from "../../flow/core/triage.ts";
import { countsAsRefine, type IssueState, type Job, type Work } from "../../flow/core/types.ts";

/**
 * plan の見直しの答えから関門の番を作るとき、ほかの欄の埋め草にする（core/plan.ts の gateState・src/director/plan.ts）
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

const REFINE_PHASES: ReadonlySet<string | null> = new Set(["refining", "researching"]);
const FIX_JOBS: ReadonlySet<Job | null> = new Set<Job>(["fix", "rereview", "reassess"]);

/** 関門の枠の種類（直し・見直し・レビュー待ちは実装、調査はリファインメントの枠） */
export function gateWork(p: { phase: string | null; job: Job | null }): Work {
  if (countsAsRefine(p.job) || REFINE_PHASES.has(p.phase)) return "refine";
  return FIX_JOBS.has(p.job) || p.phase === "fixing" ? "fix" : "implement";
}

const NO_OWNERS: Owners = new Map();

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

/** 並びの順を持たない番（前の版の控え）は、人が頼んだ・優先度の無いものとして数える */
const UNRANKED = queueRank([], false);

/**
 * レビューの起こし直しも gateWork が fix にするので、直しの待ちと一緒に先に見る。その後は並びの順（優先度と、自動の
 * 実装に回りそうか。flow/core/triage.ts）、同じなら待ちに入った順
 */
function byStartOrder(a: IssueState, b: IssueState): number {
  const af = a.work === "fix" ? 0 : 1;
  const bf = b.work === "fix" ? 0 : 1;
  if (af !== bf) return af - bf;
  const ar = a.rank ?? UNRANKED;
  const br = b.rank ?? UNRANKED;
  return ar === br ? byWaitingOrder(a, b) : ar - br;
}

const slotKey = (owner: string, kind: SlotKind, limits: Limits): string =>
  limits.refinePerOwner === undefined ? owner : `${kind}:${owner}`;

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
 * 人が急がせた Issue だけが使える、人ごとに 1 本の予備が空いているか。種類を合わせて 1 本なので、どの種類も上限を超えていない
 * ときだけ空いている（使っている Issue を別に覚えない）
 */
const spareLeft = (byOwner: ReadonlyMap<string, number>, owner: string, limits: Limits): boolean =>
  SLOT_KINDS.every(
    (kind) => (byOwner.get(slotKey(owner, kind, limits)) ?? 0) <= limitFor(limits, owner, kind),
  );

/**
 * 1 人の枠が埋まっても、ほかの人の Issue は選ぶ。直しの待ちが先に枠を取るだけで、枠の数え方は変えない。
 * 種類を分けるときは、ある種類の枠が埋まっていても、ほかの種類の枠が空いていればその待ちを選ぶ。空いた枠はほかの種類に貸さない。
 * 人が急がせた Issue（priority:p0）は、人ごとの上限を 1 本だけ超えてよい（全体の上限は超えない）
 */
export function selectToStart(
  states: readonly IssueState[],
  owners: Owners = NO_OWNERS,
  limits: Limits = DEFAULT_LIMITS,
): number[] {
  const counted = busy(states, owners, limits);
  const spareOf = (state: IssueState, owner: string): number =>
    Number(urgentRank(state.rank ?? UNRANKED) && spareLeft(counted.byOwner, owner, limits));
  let total = counted.total;
  const chosen: number[] = [];
  for (const state of states.filter((s) => s.turn === "waiting").toSorted(byStartOrder)) {
    if (limits.total !== null && total >= limits.total) break;
    const kind = slotKindOf(state);
    const owner = ownerKey(owners, state.issue);
    const key = slotKey(owner, kind, limits);
    const mine = counted.byOwner.get(key) ?? 0;
    if (mine >= limitFor(limits, owner, kind) + spareOf(state, owner)) continue;
    counted.byOwner.set(key, mine + 1);
    total++;
    chosen.push(state.issue);
  }
  return chosen;
}
