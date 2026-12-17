/**
 * 起動の口ごとの回数の見積もり（docs/design/routines.md の「起動の回数を数える」）。
 *
 * Routine の起動の API は、1 つの口で 1 時間に約 30 回まで。上限に当たるまで残りが分からないので、指揮が口ごとに
 * 呼んだ回数を自分で数え、残りが少なくなったら仕事の重さの順に絞る（直し・レビューの起こし直しは絞らない）。
 * 待たせた起動は、枠の待ちと同じに、空く時刻に見直しで起動し直す（人待ちにしない）。
 * 起動の API は、アカウントごとにも 1 時間に約 100 回まで。同じアカウントの名前（core/ports.ts の portAccounts）の口の回数を
 * 合わせて数え、「口の残り」と「アカウントの残り」の小さいほうで絞る。アカウントの名前の無い口は、口ごとの上限だけ。
 */
import type { PortAccounts } from "./ports.ts";
import type { Job } from "./types.ts";

/**
 * holdRefineAt・holdImplementAt: 残りがこの回数以下なら、その仕事を待たせる
 */
export type FireBudget = {
  limit: number;
  windowMs: number;
  holdRefineAt: number;
  holdImplementAt: number;
  accountLimit: number;
};

export const DEFAULT_FIRE_BUDGET: FireBudget = {
  limit: 30,
  windowMs: 60 * 60_000,
  holdRefineAt: 10,
  holdImplementAt: 4,
  accountLimit: 100,
};

/** どれも秘密でない。空・無しなら既定 */
export type FireBudgetVars = {
  FIRE_LIMIT?: string | undefined;
  FIRE_LIMIT_WINDOW_MINUTES?: string | undefined;
  FIRE_HOLD_REFINE_AT?: string | undefined;
  FIRE_HOLD_IMPLEMENT_AT?: string | undefined;
  FIRE_LIMIT_PER_ACCOUNT?: string | undefined;
};

/** 0 から 9999 の整数（空・無しは undefined・合わなければ null） */
const whole = (raw: string | undefined): number | null | undefined => {
  const v = (raw ?? "").trim();
  if (v === "") return undefined;
  return /^(0|[1-9][0-9]{0,3})$/.test(v) ? Number(v) : null;
};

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
    const n = whole(vars[name]);
    if (n === undefined) return fallback;
    if (n === null || !ok(n)) {
      problems.push(`${name} が合いません`);
      return fallback;
    }
    return n;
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

/** 残りがこの数以下なら待たせる。直し・レビューの起こし直しは絞らない（null） */
export function holdAtOf(job: Job, budget: FireBudget): number | null {
  if (job === "refine") return budget.holdRefineAt;
  if (job === "implement") return budget.holdImplementAt;
  return null;
}

/** アカウントの名前の無い口は、accountCalls が undefined */
export const remainingOf = (calls: number, budget: FireBudget, accountCalls?: number): number =>
  Math.min(
    budget.limit - calls,
    accountCalls === undefined ? Infinity : budget.accountLimit - accountCalls,
  );

/** 直しは上限まで呼んでよい */
export function hasRoom(
  calls: number,
  job: Job,
  budget: FireBudget,
  accountCalls?: number,
): boolean {
  return remainingOf(calls, budget, accountCalls) > (holdAtOf(job, budget) ?? 0);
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

const roomOf = (count: PortCount, job: Job, budget: FireBudget): boolean =>
  hasRoom(count.portTimes.length, job, budget, count.accountTimes?.length);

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

/**
 * 起動を待たせるなら、候補の口のどれかが空くいちばん早い時刻（係の時計のミリ秒。口ごとに、429 の待ちの終わりと、
 * 口の側・アカウントの側の数えで空く時刻のうち遅いほう）。待たせないなら null。
 * 429 の待ちの中の口は、数えが少なくても残りが無いと扱う（起動の受け手はその口を飛ばすので、残りの少ない控えの口を、
 * 直しのために取っておく）。
 * 1 つでも呼べる口があれば待たせない（控えの口で起動する）。口が無ければ待たせない（起動の受け手が人の番にする）。
 * 直し・レビューの起こし直しは待たせない（429 の待ちは、起動の受け手に任せる）。
 */
export function fireHoldUntil(
  candidates: readonly string[],
  calls: FireCalls,
  job: Job,
  budget: FireBudget,
  now: number,
  limited: ReadonlyMap<string, number> = new Map(),
  accounts: PortAccounts = new Map(),
): number | null {
  const holdAt = holdAtOf(job, budget);
  if (holdAt === null || candidates.length === 0) return null;
  let until: number | null = null;
  for (const port of candidates) {
    const count = countOf(port, calls, accounts, budget, now);
    const limitedUntil = limited.get(port);
    const blocked = limitedUntil !== undefined && limitedUntil > now;
    if (roomOf(count, job, budget) && !blocked) return null;
    const byPort = freeAt(count.portTimes, budget.limit, holdAt, budget, now);
    const byAccount =
      count.accountTimes === null
        ? now
        : freeAt(count.accountTimes, budget.accountLimit, holdAt, budget, now);
    const byCount = Math.max(byPort, byAccount);
    const at = blocked ? Math.max(limitedUntil, byCount) : byCount;
    until = until === null ? at : Math.min(until, at);
  }
  return until;
}

/** 登録の順に並ぶ。remaining: 口の残りとアカウントの残りの小さいほう */
export type PortRoom = { port: string; remaining: number; room: boolean; limited: boolean };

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
    ...ports.filter((p) => !p.limited).toSorted((a, b) => b.remaining - a.remaining),
    ...ports.filter((p) => p.limited),
  ],
} as const satisfies Record<string, (ports: readonly PortRoom[]) => PortRoom[]>;

export type FirePortOrder = keyof typeof FIRE_PORT_ORDERS;

export const DEFAULT_FIRE_PORT_ORDER: FirePortOrder = "first";

const isFirePortOrder = (v: string): v is FirePortOrder => Object.hasOwn(FIRE_PORT_ORDERS, v);

/** 知らない値は既定にし、problems に理由を残す */
export function parseFirePortOrder(raw: string | undefined): {
  order: FirePortOrder;
  problems: string[];
} {
  const v = (raw ?? "").trim();
  if (v === "") return { order: DEFAULT_FIRE_PORT_ORDER, problems: [] };
  if (isFirePortOrder(v)) return { order: v, problems: [] };
  return { order: DEFAULT_FIRE_PORT_ORDER, problems: ["FIRE_PORT_ORDER が合いません"] };
}

/** limited: 起動の上限（429）で待っている口と、待つ終わりの時刻 */
export function orderByRoom(
  candidates: readonly string[],
  calls: FireCalls,
  job: Job,
  budget: FireBudget,
  now: number,
  accounts: PortAccounts = new Map(),
  order: FirePortOrder = DEFAULT_FIRE_PORT_ORDER,
  limited: ReadonlyMap<string, number> = new Map(),
): string[] {
  const rooms = candidates.map((port): PortRoom => {
    const count = countOf(port, calls, accounts, budget, now);
    return {
      port,
      remaining: remainingOfCount(count, budget),
      room: roomOf(count, job, budget),
      limited: (limited.get(port) ?? 0) > now,
    };
  });
  return FIRE_PORT_ORDERS[order](rooms).map((p) => p.port);
}

const holdingOf = (room: (job: Job) => boolean): Job[] =>
  (["refine", "implement"] as const).filter((job) => !room(job));

/** `GET /state`。holding はアカウントの残りも含めて決める */
export type FirePortView = { port: string; calls: number; remaining: number; holding: Job[] };

/** 呼んだ口だけ */
export function firePortViews(
  calls: FireCalls,
  budget: FireBudget,
  now: number,
  accounts: PortAccounts = new Map(),
): FirePortView[] {
  return [...calls.keys()]
    .toSorted()
    .map((port) => {
      const count = countOf(port, calls, accounts, budget, now);
      const n = count.portTimes.length;
      const holding = holdingOf((job) => roomOf(count, job, budget));
      return { port, calls: n, remaining: Math.max(0, budget.limit - n), holding };
    })
    .filter((v) => v.calls > 0);
}

/** `GET /state` の fireAccounts */
export type FireAccountView = {
  account: string;
  calls: number;
  remaining: number;
  holding: Job[];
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
    .toSorted()
    .map((account) => {
      const n = accountCallsOf(calls, accounts, account, budget, now).length;
      const left = budget.accountLimit - n;
      const holding = holdingOf((job) => left > (holdAtOf(job, budget) ?? 0));
      return { account, calls: n, remaining: Math.max(0, left), holding };
    })
    .filter((v) => v.calls > 0);
}
