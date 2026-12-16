/**
 * 起動の口ごとの回数の見積もり（Issue #238。docs/routines.md の「起動の回数を数える」）。
 *
 * Routine の起動の API は、1 つの口で 1 時間に約 30 回まで。上限に当たるまで残りが分からないので、指揮が口ごとに、
 * この時間の幅（既定 60 分）に呼んだ回数を自分で数える。残りが少なくなったら、仕事の重さの順に絞る:
 * 直し・レビューの起こし直しは絞らない → 実装は残り FIRE_HOLD_IMPLEMENT_AT（既定 4）回で待つ →
 * リファインメントは残り FIRE_HOLD_REFINE_AT（既定 10）回で待つ。
 * 待たせた起動は、枠の待ちと同じに、空く時刻に見直しで起動し直す（人待ちにしない）。
 * 429 を受けたときの動き（待って起動し直す・控えの口に移る。core/ports.ts）は変えない。
 *
 * core は環境変数も時計も読まない。Worker（src/ports.ts）が文字列を渡し、指揮が呼んだ時刻を渡す。
 */
import type { Job } from "./types.ts";

/**
 * 起動の回数の設定。limit: 時間の幅の中で 1 つの口を呼べる回数・windowMs: 数える時間の幅・
 * holdRefineAt: 残りがこの回数以下ならリファインメントを待たせる・holdImplementAt: 残りがこの回数以下なら実装も待たせる
 */
export type FireBudget = {
  limit: number;
  windowMs: number;
  holdRefineAt: number;
  holdImplementAt: number;
};

export const DEFAULT_FIRE_BUDGET: FireBudget = {
  limit: 30,
  windowMs: 60 * 60_000,
  holdRefineAt: 10,
  holdImplementAt: 4,
};

/** 起動の回数の設定の環境変数（どれも秘密でない。空・無しなら既定） */
export type FireBudgetVars = {
  FIRE_LIMIT?: string;
  FIRE_LIMIT_WINDOW_MINUTES?: string;
  FIRE_HOLD_REFINE_AT?: string;
  FIRE_HOLD_IMPLEMENT_AT?: string;
};

/** 0 から 9999 の整数（空・無しは undefined・合わなければ null） */
const whole = (raw: string | undefined): number | null | undefined => {
  const v = (raw ?? "").trim();
  if (v === "") return undefined;
  return /^(0|[1-9][0-9]{0,3})$/.test(v) ? Number(v) : null;
};

/**
 * 起動の回数の設定を読む。上限は 1 から 9999・時間の幅は 1 から 1440 分・残りのしきい値は 0 から上限未満で、
 * 実装のしきい値はリファインメントのしきい値以下（重さの順）。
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
  if (holdImplementAt > holdRefineAt) {
    problems.push(
      "FIRE_HOLD_IMPLEMENT_AT が FIRE_HOLD_REFINE_AT より大きいので、どちらも既定にします",
    );
    return {
      budget: {
        limit,
        windowMs: minutes * 60_000,
        holdRefineAt: Math.min(DEFAULT_FIRE_BUDGET.holdRefineAt, limit - 1),
        holdImplementAt: Math.min(DEFAULT_FIRE_BUDGET.holdImplementAt, limit - 1),
      },
      problems,
    };
  }
  return {
    budget: { limit, windowMs: minutes * 60_000, holdRefineAt, holdImplementAt },
    problems,
  };
}

/** その仕事を待たせる残りの回数（残りがこの数以下なら待たせる）。直し・レビューの起こし直しは絞らない（null） */
export function holdAtOf(job: Job, budget: FireBudget): number | null {
  if (job === "refine") return budget.holdRefineAt;
  if (job === "implement") return budget.holdImplementAt;
  return null;
}

/** その口で、その仕事を今呼んでよいか（calls: 時間の幅の中で呼んだ回数）。直しは上限まで呼んでよい */
export function hasRoom(calls: number, job: Job, budget: FireBudget): boolean {
  return budget.limit - calls > (holdAtOf(job, budget) ?? 0);
}

/**
 * 口ごとの、時間の幅の中で呼んだ時刻（古い順）。指揮が覚えた呼んだ時刻のうち、now - windowMs より後のものだけ
 */
export type FireCalls = ReadonlyMap<string, readonly number[]>;

const callsOf = (calls: FireCalls, port: string, budget: FireBudget, now: number): number[] =>
  (calls.get(port) ?? []).filter((t) => t > now - budget.windowMs);

/**
 * 起動を待たせるなら、その口が空く（その仕事を呼べるようになる）いちばん早い時刻。待たせないなら null。
 * candidates: 回の持ち主がその仕事で試す口の並び（core/ports.ts の candidatePorts）。
 * limited: 起動の上限（429）で待っている口と、待つ終わりの時刻（指揮の fire_ports。過ぎていないものだけ）。
 * 429 の待ちの中の口は、数えが少なくても残りが無いと扱う（起動の受け手はその口を飛ばすので、残りの少ない控えの口を、
 * 直しのために取っておく）。その口が空くのは、429 の待ちの終わりと、数えで空く時刻の遅いほう。
 * 1 つでも呼べる口があれば待たせない（控えの口で起動する）。口が無ければ待たせない（起動の受け手が人の番にする）。
 * 直し・レビューの起こし直しは待たせない（429 の待ちは、今のとおり起動の受け手に任せる）
 */
export function fireHoldUntil(
  candidates: readonly string[],
  calls: FireCalls,
  job: Job,
  budget: FireBudget,
  now: number,
  limited: ReadonlyMap<string, number> = new Map(),
): number | null {
  const holdAt = holdAtOf(job, budget);
  if (holdAt === null || candidates.length === 0) return null;
  let until: number | null = null;
  for (const port of candidates) {
    const times = callsOf(calls, port, budget, now);
    const limitedUntil = limited.get(port);
    const blocked = limitedUntil !== undefined && limitedUntil > now;
    const room = hasRoom(times.length, job, budget);
    if (room && !blocked) return null;
    // 数えで呼べるのは、呼んだ回数が limit - holdAt - 1 まで減ったとき。古い順に、その分が幅の外へ出る時刻
    const byCount = room
      ? now
      : times[times.length - (budget.limit - holdAt - 1) - 1] + budget.windowMs;
    const at = blocked ? Math.max(limitedUntil, byCount) : byCount;
    until = until === null ? at : Math.min(until, at);
  }
  return until;
}

/**
 * 起動の受け手が試す口の順。その仕事を呼べる口を先に、残りが少ない口を後ろに並べる（それぞれの中は今の順のまま）。
 * 絞る口を後ろに回すだけで、外さない（見直しで決めた後に回数が増えても、429 で待つ今の動きに任せる）
 */
export function orderByRoom(
  candidates: readonly string[],
  calls: FireCalls,
  job: Job,
  budget: FireBudget,
  now: number,
): string[] {
  const room = (port: string) => hasRoom(callsOf(calls, port, budget, now).length, job, budget);
  return [...candidates.filter(room), ...candidates.filter((p) => !room(p))];
}

/** 口の今の様子（`GET /state`）。calls: 時間の幅の中で呼んだ回数・holding: 待たせている仕事（refine・implement の順。無ければ空） */
export type FirePortView = { port: string; calls: number; remaining: number; holding: Job[] };

/** 口ごとの今の様子（呼んだ口だけ。口の名前の順） */
export function firePortViews(calls: FireCalls, budget: FireBudget, now: number): FirePortView[] {
  return [...calls.keys()]
    .toSorted()
    .map((port) => {
      const n = callsOf(calls, port, budget, now).length;
      const holding = (["refine", "implement"] as const).filter((job) => !hasRoom(n, job, budget));
      return { port, calls: n, remaining: Math.max(0, budget.limit - n), holding };
    })
    .filter((v) => v.calls > 0);
}
