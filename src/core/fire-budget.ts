/**
 * 起動の口ごとの回数の見積もり（Issue #238。docs/routines.md の「起動の回数を数える」）。
 *
 * Routine の起動の API は、1 つの口で 1 時間に約 30 回まで。上限に当たるまで残りが分からないので、指揮が口ごとに、
 * この時間の幅（既定 60 分）に呼んだ回数を自分で数える。残りが少なくなったら、仕事の重さの順に絞る:
 * 直し・レビューの起こし直しは絞らない → 実装は残り FIRE_HOLD_IMPLEMENT_AT（既定 4）回で待つ →
 * リファインメントは残り FIRE_HOLD_REFINE_AT（既定 10）回で待つ。
 * 待たせた起動は、枠の待ちと同じに、空く時刻に見直しで起動し直す（人待ちにしない）。
 * 429 を受けたときの動き（待って起動し直す・控えの口に移る。core/ports.ts）は変えない。
 * アカウントの段（Issue #306）: 起動の API は、アカウントごとにも 1 時間に約 100 回まで。口の登録に付けたアカウントの名前
 * （core/ports.ts の portAccounts）が同じ口の回数を合わせて数え、「口の残り」と「アカウントの残り」の小さいほうで絞る。
 * アカウントの名前の無い口は、アカウントの段で数えない（口ごとの上限だけ）。
 *
 * core は環境変数も時計も読まない。Worker（src/ports.ts）が文字列を渡し、指揮が呼んだ時刻を渡す。
 */
import type { PortAccounts } from "./ports.ts";
import type { Job } from "./types.ts";

/**
 * 起動の回数の設定。limit: 時間の幅の中で 1 つの口を呼べる回数・windowMs: 数える時間の幅・
 * holdRefineAt: 残りがこの回数以下ならリファインメントを待たせる・holdImplementAt: 残りがこの回数以下なら実装も待たせる・
 * accountLimit: 時間の幅の中で 1 つのアカウント（同じアカウントの名前の口を合わせて）を呼べる回数（Issue #306）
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

/** 起動の回数の設定の環境変数（どれも秘密でない。空・無しなら既定） */
export type FireBudgetVars = {
  FIRE_LIMIT?: string;
  FIRE_LIMIT_WINDOW_MINUTES?: string;
  FIRE_HOLD_REFINE_AT?: string;
  FIRE_HOLD_IMPLEMENT_AT?: string;
  FIRE_LIMIT_PER_ACCOUNT?: string;
};

/** 0 から 9999 の整数（空・無しは undefined・合わなければ null） */
const whole = (raw: string | undefined): number | null | undefined => {
  const v = (raw ?? "").trim();
  if (v === "") return undefined;
  return /^(0|[1-9][0-9]{0,3})$/.test(v) ? Number(v) : null;
};

/**
 * 起動の回数の設定を読む。上限は 1 から 9999・時間の幅は 1 から 1440 分・残りのしきい値は 0 から上限未満で、
 * 実装のしきい値はリファインメントのしきい値以下（重さの順）。アカウントの上限は 1 から 9999 で、リファインメントのしきい値より大きい
 * （しきい値以下だと、アカウントの名前のある口がいつまでも空かない）。
 * 合わない値は使わずに既定にし、problems に理由を残す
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

/** その仕事を待たせる残りの回数（残りがこの数以下なら待たせる）。直し・レビューの起こし直しは絞らない（null） */
export function holdAtOf(job: Job, budget: FireBudget): number | null {
  if (job === "refine") return budget.holdRefineAt;
  if (job === "implement") return budget.holdImplementAt;
  return null;
}

/**
 * 口の残り（Issue #306）。口の残り（limit - calls）と、アカウントの名前があればアカウントの残り（accountLimit - accountCalls）の小さいほう。
 * accountCalls: その口のアカウントの、時間の幅の中で呼んだ回数（アカウントの名前の無い口は undefined）
 */
export const remainingOf = (calls: number, budget: FireBudget, accountCalls?: number): number =>
  Math.min(
    budget.limit - calls,
    accountCalls === undefined ? Infinity : budget.accountLimit - accountCalls,
  );

/**
 * その口で、その仕事を今呼んでよいか（calls: 時間の幅の中で呼んだ回数・accountCalls: その口のアカウントの回数。
 * アカウントの名前の無い口は無し）。口の残りとアカウントの残りの小さいほうを、仕事のしきい値と比べる。直しは上限まで呼んでよい
 */
export function hasRoom(
  calls: number,
  job: Job,
  budget: FireBudget,
  accountCalls?: number,
): boolean {
  return remainingOf(calls, budget, accountCalls) > (holdAtOf(job, budget) ?? 0);
}

/**
 * 口ごとの、時間の幅の中で呼んだ時刻（古い順）。指揮が覚えた呼んだ時刻のうち、now - windowMs より後のものだけ
 */
export type FireCalls = ReadonlyMap<string, readonly number[]>;

const callsOf = (calls: FireCalls, port: string, budget: FireBudget, now: number): number[] =>
  (calls.get(port) ?? []).filter((t) => t > now - budget.windowMs);

/** アカウントの、時間の幅の中で呼んだ時刻（同じアカウントの名前の口を合わせて。古い順） */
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

/**
 * 1 つの口の数え（Issue #306）。portTimes: 口の呼んだ時刻・accountTimes: アカウントの呼んだ時刻（アカウントの名前の無い口は null）
 */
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
 * 起動を待たせるなら、その口が空く（その仕事を呼べるようになる）いちばん早い時刻。待たせないなら null。
 * candidates: 回の持ち主がその仕事で試す口の並び（core/ports.ts の candidatePorts）。
 * limited: 起動の上限（429）で待っている口と、待つ終わりの時刻（指揮の fire_ports。過ぎていないものだけ）。
 * 429 の待ちの中の口は、数えが少なくても残りが無いと扱う（起動の受け手はその口を飛ばすので、残りの少ない控えの口を、
 * 直しのために取っておく）。その口が空くのは、429 の待ちの終わりと、数えで空く時刻の遅いほう。
 * 1 つでも呼べる口があれば待たせない（控えの口で起動する）。口が無ければ待たせない（起動の受け手が人の番にする）。
 * 直し・レビューの起こし直しは待たせない（429 の待ちは、今のとおり起動の受け手に任せる）。
 * accounts: 口の名前 → アカウントの名前の引き（Issue #306）。アカウントの名前のある口は、口の残りとアカウントの残りの小さいほうで見て、
 * 数えで空く時刻は、口の側とアカウントの側の遅いほう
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

/**
 * 口の選び方に渡す、1 つの口の様子（登録の順に並ぶ）。remaining: 口の残りとアカウントの残りの小さいほう・
 * room: その仕事を呼べるか・limited: 起動の上限（429）で待っているか
 */
export type PortRoom = { port: string; remaining: number; room: boolean; limited: boolean };

/**
 * 口の選び方（Issue #306。環境変数 FIRE_PORT_ORDER）。方法の名前 → 並べ方。起動の受け手は、並べた順に、使い切っていない・
 * 429 で待っていない最初の口を呼ぶ（core/ports.ts の pickPort）。方法を足すときは、この表に 1 行足す。
 * - first（既定）: 登録の順に、呼べる最初の口。その仕事を呼べる口を先に、残りが少ない口を後ろに並べる（それぞれの中は登録の順）
 * - most-room: 429 で待っていない口のうち、残りがいちばん多い口（同じなら登録の順）。429 で待っている口は後ろ
 * どちらも、絞る口を後ろに回すだけで、外さない（見直しで決めた後に回数が増えても、429 で待つ今の動きに任せる）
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

/** 口の選び方の設定を読む（無ければ first。知らない値は first にし、problems に理由を残す） */
export function parseFirePortOrder(raw: string | undefined): {
  order: FirePortOrder;
  problems: string[];
} {
  const v = (raw ?? "").trim();
  if (v === "") return { order: DEFAULT_FIRE_PORT_ORDER, problems: [] };
  if (isFirePortOrder(v)) return { order: v, problems: [] };
  return { order: DEFAULT_FIRE_PORT_ORDER, problems: ["FIRE_PORT_ORDER が合いません"] };
}

/**
 * 起動の受け手が試す口の順（選び方は order。FIRE_PORT_ORDERS）。accounts: 口の名前 → アカウントの名前の引き（Issue #306）・
 * limited: 起動の上限（429）で待っている口と、待つ終わりの時刻（過ぎていないものだけ見る）
 */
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

/** 待たせている仕事（refine・implement の順。無ければ空） */
const holdingOf = (room: (job: Job) => boolean): Job[] =>
  (["refine", "implement"] as const).filter((job) => !room(job));

/** 口の今の様子（`GET /state`）。calls: 時間の幅の中で呼んだ回数・remaining: 口の残り・holding: 待たせている仕事（アカウントの残りも含めた判断） */
export type FirePortView = { port: string; calls: number; remaining: number; holding: Job[] };

/** 口ごとの今の様子（呼んだ口だけ。口の名前の順） */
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

/**
 * アカウントの今の様子（`GET /state` の fireAccounts。Issue #306）。calls: 同じアカウントの名前の口の、時間の幅の中で呼んだ回数の合計・
 * remaining: アカウントの残り・holding: アカウントの残りで待たせている仕事
 */
export type FireAccountView = {
  account: string;
  calls: number;
  remaining: number;
  holding: Job[];
};

/** アカウントごとの今の様子（呼んだアカウントだけ。アカウントの名前の順） */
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
