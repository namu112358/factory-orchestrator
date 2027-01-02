import * as v from "valibot";

import { limitMs, limitOf } from "../../flow/core/limits.ts";
import { byCodeUnit } from "../../flow/core/order.ts";
import { decimalInt, envValue } from "../../flow/core/schema.ts";
import { urgentRank } from "../../flow/core/triage.ts";
import { countsAsRefine, type Job, type RefineLane } from "../../flow/core/types.ts";
/**
 * 起動の口ごとの回数の見積もり（docs/design/routines.md の「起動の回数を数える」）。
 *
 * Routine の起動の API は、上限に当たるまで残りが分からないので、オーケストレーターが口ごとに呼んだ回数を自分で数え、
 * 残りが少なくなったら仕事の重さの順に絞る（直し・レビューの起こし直しは絞らない）。既定の値の根拠は limits.json にある。
 * 待たせた起動は、枠の待ちと同じに、空く時刻に見直しで起動し直す（人待ちにしない）。
 * 上限はアカウントごとにもあるので、同じアカウントの名前（core/ports.ts の portAccounts）の口の回数を合わせて数え、
 * 「口の残り」と「アカウントの残り」の小さいほうで絞る。アカウントの名前の無い口は、口ごとの上限だけ。
 */
import { maskAccountName } from "./account-name.ts";
import { isFallbackPort, type PortAccounts } from "./ports.ts";
import type { SlotKind } from "./slot.ts";

/**
 * 残りがこの回数以下なら待たせる。holdRefineAt: 優先度の列のリファインメント・holdImplementAt: 自動の範囲の列のリファインメントと実装
 */
export type FireBudget = {
  limit: number;
  windowMs: number;
  holdRefineAt: number;
  holdImplementAt: number;
  accountLimit: number;
};

export const DEFAULT_FIRE_BUDGET: FireBudget = {
  limit: limitOf("fire-per-port"),
  windowMs: limitMs("fire-window"),
  holdRefineAt: limitOf("fire-hold-refine"),
  holdImplementAt: limitOf("fire-hold-implement"),
  accountLimit: limitOf("fire-per-account"),
};

/** どれも秘密でない。空・無しなら既定 */
export type FireBudgetVars = {
  FIRE_LIMIT?: string | undefined;
  FIRE_LIMIT_WINDOW_MINUTES?: string | undefined;
  FIRE_HOLD_REFINE_AT?: string | undefined;
  FIRE_HOLD_IMPLEMENT_AT?: string | undefined;
  FIRE_LIMIT_PER_ACCOUNT?: string | undefined;
};

const whole = decimalInt(0, 9999);

/**
 * アカウントの上限は、リファインメントのしきい値より大きくする（しきい値以下だと、アカウントの名前のある口がいつまでも
 * 空かない）。合わない値は使わずに既定にし、problems に理由を残す
 */
export function parseFireBudget(vars: FireBudgetVars): { budget: FireBudget; problems: string[] } {
  const problems: string[] = [];
  const pick = (
    name: keyof FireBudgetVars,
    fallback: number,
    ok: (n: number) => boolean,
  ): number => {
    const n = envValue(v.pipe(whole, v.check(ok)), vars[name]);
    if (n === null) problems.push(`${name} が合いません`);
    return n ?? fallback;
  };
  const limit = pick("FIRE_LIMIT", DEFAULT_FIRE_BUDGET.limit, (n) => n >= 1);
  const minutes = pick(
    "FIRE_LIMIT_WINDOW_MINUTES",
    DEFAULT_FIRE_BUDGET.windowMs / 60_000,
    (n) => n >= 1 && n <= 1440,
  );
  const below = (n: number) => n < limit;
  const holdRefineAt = pick(
    "FIRE_HOLD_REFINE_AT",
    Math.min(DEFAULT_FIRE_BUDGET.holdRefineAt, limit - 1),
    below,
  );
  // 実装のしきい値を置いていなければ、既定をリファインメントのしきい値以下に収める（リファインメントだけを緩めた設定を生かす）
  const holdImplementAt = pick(
    "FIRE_HOLD_IMPLEMENT_AT",
    Math.min(DEFAULT_FIRE_BUDGET.holdImplementAt, limit - 1, holdRefineAt),
    below,
  );
  // 重さの順（実装はリファインメントより後に待たせる）に合わなければ、どちらも既定にする
  const ordered = holdImplementAt <= holdRefineAt;
  if (!ordered) {
    problems.push(
      "FIRE_HOLD_IMPLEMENT_AT が FIRE_HOLD_REFINE_AT より大きいので、どちらも既定にします",
    );
  }
  const holds = ordered
    ? { holdRefineAt, holdImplementAt }
    : {
        holdRefineAt: Math.min(DEFAULT_FIRE_BUDGET.holdRefineAt, limit - 1),
        holdImplementAt: Math.min(DEFAULT_FIRE_BUDGET.holdImplementAt, limit - 1),
      };
  const accountLimit = pick(
    "FIRE_LIMIT_PER_ACCOUNT",
    Math.max(DEFAULT_FIRE_BUDGET.accountLimit, holds.holdRefineAt + 1),
    (n) => n >= 1 && n > holds.holdRefineAt,
  );
  return {
    budget: { limit, windowMs: minutes * 60_000, ...holds, accountLimit },
    problems,
  };
}

/** 絞る重さを決める、起動する仕事。リファインメントの lane は、列が分からなければ持たない（priority として絞る）。rank は待ちの並びの順（flow/core/triage.ts） */
export type FireWork = { job: Job; lane?: RefineLane; rank?: number };

/**
 * 残りがこの数以下なら待たせる。直し・レビューの起こし直しは絞らない（null）。自動の範囲の列は、そのまま実装まで進む見込みなので、
 * 実装と同じ所まで起動する。人が急がせた Issue は、呼べる口が 1 つも無いときだけ待たせる（起動の受け手に任せると、429 が
 * 長引いたときに人待ちになる）
 */
function holdAtOf({ job, lane, rank }: FireWork, budget: FireBudget): number | null {
  const refining = countsAsRefine(job);
  if (!refining && job !== "implement") return null;
  if (rank !== undefined && urgentRank(rank)) return 0;
  return refining && lane !== "scope" ? budget.holdRefineAt : budget.holdImplementAt;
}

/** アカウントの名前の無い口は、accountCalls が undefined */
const remainingOf = (calls: number, budget: FireBudget, accountCalls?: number): number =>
  Math.min(
    budget.limit - calls,
    accountCalls === undefined ? Infinity : budget.accountLimit - accountCalls,
  );

/** 直しは上限まで呼んでよい */
export function hasRoom(
  calls: number,
  work: FireWork,
  budget: FireBudget,
  accountCalls?: number,
): boolean {
  return remainingOf(calls, budget, accountCalls) > (holdAtOf(work, budget) ?? 0);
}

/** 古い順 */
export type FireCalls = ReadonlyMap<string, readonly number[]>;

const callsOf = (calls: FireCalls, port: string, budget: FireBudget, now: number): number[] =>
  (calls.get(port) ?? []).filter((t) => t > now - budget.windowMs);

const accountCallsOf = (
  calls: FireCalls,
  accounts: PortAccounts,
  account: string,
  budget: FireBudget,
  now: number,
): number[] =>
  [...calls.keys()]
    .filter((port) => accounts.get(port) === account)
    .flatMap((port) => callsOf(calls, port, budget, now))
    .toSorted((a, b) => a - b);

/** accountTimes: アカウントの名前の無い口は null */
type PortCount = { portTimes: number[]; accountTimes: number[] | null };

const countOf = (
  port: string,
  calls: FireCalls,
  accounts: PortAccounts,
  budget: FireBudget,
  now: number,
): PortCount => {
  const account = accounts.get(port);
  return {
    portTimes: callsOf(calls, port, budget, now),
    accountTimes:
      account === undefined ? null : accountCallsOf(calls, accounts, account, budget, now),
  };
};

const roomOf = (count: PortCount, work: FireWork, budget: FireBudget): boolean =>
  hasRoom(count.portTimes.length, work, budget, count.accountTimes?.length);

const remainingOfCount = (count: PortCount, budget: FireBudget): number =>
  remainingOf(count.portTimes.length, budget, count.accountTimes?.length);

/**
 * 数え（times。古い順）が、上限 cap のもとで、残りが holdAt を超えるまで減るいちばん早い時刻。今もう超えていれば now。
 * 呼べるのは、呼んだ回数が cap - holdAt - 1 まで減ったとき。古い順に、その分が幅の外へ出る時刻
 */
const freeAt = (
  times: readonly number[],
  cap: number,
  holdAt: number,
  budget: FireBudget,
  now: number,
): number => {
  const keep = cap - holdAt - 1;
  if (times.length <= keep) return now;
  return (times[times.length - keep - 1] ?? now) + budget.windowMs;
};

/** 口の側とアカウントの側の数えの、どちらも空く時刻 */
const countFreeAt = (count: PortCount, holdAt: number, budget: FireBudget, now: number): number =>
  Math.max(
    freeAt(count.portTimes, budget.limit, holdAt, budget, now),
    count.accountTimes === null
      ? now
      : freeAt(count.accountTimes, budget.accountLimit, holdAt, budget, now),
  );

/** 口の使われ方。limited: 起動の上限（429）で待っている口と、待つ終わりの時刻 */
type PortUse = {
  calls: FireCalls;
  budget: FireBudget;
  limited?: ReadonlyMap<string, number>;
  accounts?: PortAccounts;
};

/**
 * 起動を待たせるなら、候補の口のどれかが空くいちばん早い時刻（Worker の時計のミリ秒。口ごとに、429 の待ちの終わりと、
 * 口の側・アカウントの側の数えで空く時刻のうち遅いほう）。待たせないなら null。
 * 429 の待ちの中の口は、数えが少なくても残りが無いと扱う（起動の受け手はその口を飛ばすので、残りの少ない控えの口を、
 * 直しのために取っておく）。
 * 1 つでも呼べる口があれば待たせない（控えの口で起動する）。口が無ければ待たせない（起動の受け手が人の番にする）。
 * 直し・レビューの起こし直しは待たせない（429 の待ちは、起動の受け手に任せる）。
 */
export function fireHoldUntil(
  candidates: readonly string[],
  work: FireWork,
  now: number,
  { calls, budget, limited = new Map(), accounts = new Map() }: PortUse,
): number | null {
  const holdAt = holdAtOf(work, budget);
  if (holdAt === null || candidates.length === 0) return null;
  let until: number | null = null;
  for (const port of candidates) {
    const count = countOf(port, calls, accounts, budget, now);
    const limitedUntil = limited.get(port) ?? now;
    if (roomOf(count, work, budget) && limitedUntil <= now) return null;
    const at = Math.max(limitedUntil, countFreeAt(count, holdAt, budget, now));
    until = until === null ? at : Math.min(until, at);
  }
  return until;
}

/**
 * 登録の順に並ぶ。remaining: 口の残りとアカウントの残りの小さいほう・fallback: 仕事を指定した口の後に試す口・
 * used: アカウントを最後に使った順の番号（使っていなければ 0）・retrying: この依頼で失敗し、まだ使い切っていない口
 */
type PortRoom = {
  port: string;
  remaining: number;
  room: boolean;
  limited: boolean;
  fallback: boolean;
  used: number;
  retrying: boolean;
};

const byRemaining = (a: PortRoom, b: PortRoom): number => b.remaining - a.remaining;

/**
 * rotate の組（小さいほど先）。やり直す口を先に置かないと、失敗した直後に別のアカウントが先になり、fireRetryDelay が待ち 0 秒を
 * 返して、間を空けずに行き来する。フォールバックは、やり直す間も、残りのある指定した口より後にする（指定した口の 429 の待ちが
 * 明けたら、そちらに戻る）
 */
const turnGroup = ({ retrying, room, fallback }: PortRoom): number => {
  const [again, ready, low] = fallback ? [2, 3, 5] : [0, 1, 4];
  if (retrying) return again;
  return room ? ready : low;
};

/** やり直す口どうしは登録の順のままにする（使った順で並べると、同じ行き来が起きる） */
const byTurn = (a: PortRoom, b: PortRoom): number =>
  turnGroup(a) - turnGroup(b) || (a.retrying ? 0 : a.used - b.used);

/**
 * 環境変数 FIRE_PORT_ORDER。起動の受け手は、並べた順に、使い切っていない・429 で待っていない最初の口を呼ぶ
 * （core/ports.ts の pickPort）。どれも、絞る口を後ろに回すだけで、外さない（見直しで決めた後に回数が増えても、429 で待つ
 * 動きに任せる）
 */
export const FIRE_PORT_ORDERS = {
  first: (ports: readonly PortRoom[]): PortRoom[] => [
    ...ports.filter((p) => p.room),
    ...ports.filter((p) => !p.room),
  ],
  "most-room": (ports: readonly PortRoom[]): PortRoom[] => [
    ...ports.filter((p) => !p.limited && p.room && !p.fallback).toSorted(byRemaining),
    ...ports.filter((p) => !p.limited && !(p.room && !p.fallback)).toSorted(byRemaining),
    ...ports.filter((p) => p.limited),
  ],
  rotate: (ports: readonly PortRoom[]): PortRoom[] => ports.toSorted(byTurn),
} as const satisfies Record<string, (ports: readonly PortRoom[]) => PortRoom[]>;

export type FirePortOrder = keyof typeof FIRE_PORT_ORDERS;

const DEFAULT_FIRE_PORT_ORDER: FirePortOrder = "first";

export const FIRE_PORT_ORDER_NAMES = Object.keys(FIRE_PORT_ORDERS) as FirePortOrder[];

const firePortOrder = v.picklist(FIRE_PORT_ORDER_NAMES);

/** 知らない値は既定にし、problems に理由を残す */
export function parseFirePortOrder(raw: string | undefined): {
  order: FirePortOrder;
  problems: string[];
} {
  const order = envValue(firePortOrder, raw);
  return {
    order: order ?? DEFAULT_FIRE_PORT_ORDER,
    problems: order === null ? ["FIRE_PORT_ORDER が合いません"] : [],
  };
}

/** 口の名前 → 最後に使った順の番号（大きいほど新しい。使っていない口は入れない） */
export type PortUsed = ReadonlyMap<string, number>;

/** 同じアカウントの口は、どれを使っても、そのアカウントを使ったと数える */
const lastUsedOf = (port: string, used: PortUsed, accounts: PortAccounts): number => {
  const account = accounts.get(port);
  if (account === undefined) return used.get(port) ?? 0;
  return Math.max(0, ...[...used].filter(([p]) => accounts.get(p) === account).map(([, n]) => n));
};

/** used・retrying は rotate だけが見る */
export function orderByRoom(
  candidates: readonly string[],
  work: FireWork,
  now: number,
  {
    calls,
    budget,
    limited = new Map(),
    accounts = new Map(),
    order = DEFAULT_FIRE_PORT_ORDER,
    used = new Map(),
    retrying = new Set(),
  }: PortUse & { order?: FirePortOrder; used?: PortUsed; retrying?: ReadonlySet<string> },
): string[] {
  const rooms = candidates.map((port): PortRoom => {
    const count = countOf(port, calls, accounts, budget, now);
    return {
      port,
      remaining: remainingOfCount(count, budget),
      room: roomOf(count, work, budget),
      limited: (limited.get(port) ?? 0) > now,
      fallback: isFallbackPort(port, candidates),
      used: lastUsedOf(port, used, accounts),
      retrying: retrying.has(port),
    };
  });
  return FIRE_PORT_ORDERS[order](rooms).map((p) => p.port);
}

const HOLDABLE = [
  ["refine-priority", { job: "refine", lane: "priority" }],
  ["refine-scope", { job: "refine", lane: "scope" }],
  ["implement", { job: "implement" }],
] as const satisfies readonly (readonly [SlotKind, FireWork])[];

const holdingOf = (room: (work: FireWork) => boolean): SlotKind[] =>
  HOLDABLE.filter(([, work]) => !room(work)).map(([kind]) => kind);

/** `GET /state`。holding はアカウントの残りも含めて決める */
export type FirePortView = { port: string; calls: number; remaining: number; holding: SlotKind[] };

/** 呼んだ口だけ */
export function firePortViews(
  calls: FireCalls,
  budget: FireBudget,
  now: number,
  accounts: PortAccounts = new Map(),
): FirePortView[] {
  return [...calls.keys()]
    .toSorted(byCodeUnit)
    .map((port) => {
      const count = countOf(port, calls, accounts, budget, now);
      const n = count.portTimes.length;
      const holding = holdingOf((work) => roomOf(count, work, budget));
      return { port, calls: n, remaining: Math.max(0, budget.limit - n), holding };
    })
    .filter((view) => view.calls > 0);
}

/** `GET /state` の fireAccounts */
export type FireAccountView = {
  account: string;
  calls: number;
  remaining: number;
  holding: SlotKind[];
};

/** 呼んだアカウントだけ */
export function fireAccountViews(
  calls: FireCalls,
  budget: FireBudget,
  now: number,
  accounts: PortAccounts,
): FireAccountView[] {
  const names = new Set([...calls.keys()].flatMap((port) => accounts.get(port) ?? []));
  return [...names]
    .toSorted(byCodeUnit)
    .map((account) => {
      const n = accountCallsOf(calls, accounts, account, budget, now).length;
      const left = budget.accountLimit - n;
      const holding = holdingOf((work) => left > (holdAtOf(work, budget) ?? 0));
      return { account: maskAccountName(account), calls: n, remaining: Math.max(0, left), holding };
    })
    .filter((view) => view.calls > 0);
}
