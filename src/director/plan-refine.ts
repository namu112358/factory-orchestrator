/** リファインメントの 2 つの列・自動で拾う 1 日の上限と、枠が空いたときに見直す待ちの選び方（docs/design/routines.md・director.md） */
import type { FireWork } from "../dispatch/core/fire-budget.ts";
import { limitFor, SLOT_KINDS, withPeople } from "../dispatch/core/owner-limits.ts";
import type { Limits } from "../dispatch/core/ports.ts";
import { ownerLimitsIn, refineLimitsOf } from "../dispatch/ports.ts";
import { autoPickedRank, urgentRank } from "../flow/core/triage.ts";
import type { Job, RefineLane, Turn } from "../flow/core/types.ts";
import type { PrFact } from "../github/core/pulls.ts";
import type { PullLedger } from "../github/pull-ledger.ts";
import { nextAutoPickDayAt } from "./core/auto-pick.ts";
import { gateWork, selectToStart } from "./core/gate.ts";
import type { Plan } from "./core/plan.ts";
import type { PlanHost } from "./plan-host.ts";
import { heldWait } from "./plan-owner.ts";
import {
  autoPicksToday,
  countAutoPick,
  type GateRow,
  gateRows,
  type IssueRow,
  type PlanSql,
} from "./plan-store.ts";
import { closedCounted, forgetOverlaps, holdOverlapped, touchLedgers } from "./plan-touch.ts";
import { gateStates, queuedOf } from "./plan-views.ts";

/** リファインメントの 2 つの列と実装の枠を分けて数え、人が自分で選んだ数を重ねる */
export function planLimits(host: Pick<PlanHost, "limits" | "env">): Limits {
  const env = host.env();
  return withPeople({ ...host.limits(), refinePerOwner: refineLimitsOf(env) }, ownerLimitsIn(env));
}

const LIMITS_KEY = "plan.limits";

const grown = (before: number | null, after: number | null): boolean =>
  before !== null && (after === null || after > before);

/** 前に見たときより、枠の上限が増えたか（控えは書き換えない）。初めて見たときは、増えたとしない */
function limitsGrown(kv: SyncKvStorage, now: Limits): boolean {
  const before = kv.get<Limits>(LIMITS_KEY);
  if (before === undefined) return false;
  // 空の文字は、自分で数を選んでいない人
  const owners = ["", ...Object.keys({ ...before.people, ...now.people })];
  return (
    grown(before.total, now.total) ||
    owners.some((owner) =>
      SLOT_KINDS.some((kind) => limitFor(now, owner, kind) > limitFor(before, owner, kind)),
    )
  );
}

/** limitsGrown と同じ答え。オーケストレーターは出来事の間に作り直されるので、見た値を控えに残す */
export function limitsRaised(kv: SyncKvStorage, now: Limits): boolean {
  const raised = limitsGrown(kv, now);
  if (JSON.stringify(kv.get<Limits>(LIMITS_KEY)) !== JSON.stringify(now)) kv.put(LIMITS_KEY, now);
  return raised;
}

export const refineSlot = (x: { phase: string | null; job: Job | null }) =>
  gateWork(x) === "refine";

/**
 * 動いているリファインメントは、起動したときの列で数え続ける（途中でラベルが変わっても、もう一方の列の上限を超えさせない）
 */
export function laneKept(head: IssueRow, p: Plan, turn: Turn): RefineLane {
  const running = [head, { ...p, turn }].every((x) => x.turn === "ai" && refineSlot(x));
  return (running ? head.refine_lane : null) ?? p.lane;
}

/** 自動で拾う 1 日の上限に届いていれば、日が替わる時刻。止めないのは、人が頼んだものと急がせたもの（分割で作った子の最初の整えは、人が頼んだものに入れない） */
function autoPickHold(
  sql: PlanSql,
  { auto, rank }: { auto: boolean; rank?: number },
  limit: number | null,
  now: number,
): number | null {
  if (!auto || rank === undefined || urgentRank(rank)) return null;
  return limit !== null && autoPicksToday(sql, now) >= limit ? nextAutoPickDayAt(now) : null;
}

/** 自動で拾ったものを起動したときだけ数える（待ちは数えない） */
export function noteAutoPick(sql: PlanSql, { auto, actions }: Plan, now: number): void {
  if (auto && actions.some((a) => a.type === "fire")) countAutoPick(sql, now);
}

type StartWork = FireWork & Pick<Plan, "auto"> & { issue: number };
type StartContext = {
  sql: PlanSql;
  host: PlanHost;
  autoPickPerDay: number | null;
  now: number;
};
type StartHold = { at: number; cause: "auto-pick" | "fire-budget"; urgent: boolean };

/** 1 日の上限か起動の口の残りで待たせるなら、空く時刻と、その時刻に見直す合図 */
export function startHold(
  { sql, host, autoPickPerDay, now }: StartContext,
  work: StartWork,
): StartHold | null {
  const pickAt = autoPickHold(sql, work, autoPickPerDay, now);
  if (pickAt !== null) return { at: pickAt, cause: "auto-pick", urgent: false };
  const fireAt = host.fireHold(work.issue, work, now);
  return fireAt === null ? null : { at: fireAt, cause: "fire-budget", urgent: true };
}

/** 空きを取り合う控え（重なりか、担当者が空なので止めた待ちは入れない。GitHub で読めない待ちは、unreadable のときだけ入れる） */
const contenders = (sql: PlanSql, unreadable = false) =>
  // Issue の番号は 1 からなので、0 を渡して、除く Issue を無しにする
  gateRows(sql, 0)
    .filter((r) => !heldWait(r))
    .filter((r) => r.turn !== "waiting" || unreadable || r.unreadable_since === null);

function startHolds(c: StartContext, rows: readonly GateRow[]): Map<number, StartHold> {
  const holds = new Map<number, StartHold>();
  for (const { issue, turn, job, ...queued } of rows) {
    if (turn !== "waiting" || job === null) continue;
    const auto = autoPickedRank(queued.queue_rank ?? 0);
    const hold = startHold(c, { issue, job, auto, ...queuedOf(queued) });
    if (hold !== null) holds.set(issue, hold);
  }
  return holds;
}

type Fitting = { ready: number[]; held: (StartHold & { issue: number })[] };

/**
 * 控えから、枠の空きに入る待ちを、始める順に選ぶ（GitHub は読まない）。見直しの関門と同じ数え方なので、選んだものは、控えの
 * とおりなら起動する。
 * ready: 今すぐ見直すもの。held: 空きには入るが、1 日の上限か起動の口の残りで今は始められないもの（ready の選び方では
 * 飛ばすので、後ろの待ちをふさがない）
 */
function fittingWaiters(c: StartContext & { overlapGate: boolean }, unreadable = false): Fitting {
  const { sql, host } = c;
  const limits = planLimits(host);
  if (!c.overlapGate) forgetOverlaps(sql);
  // 枠が埋まっているときは、重なりと起動の口の残りを数えずに終える
  const all = gateStates(host, contenders(sql, unreadable));
  if (selectToStart(all.others, all.owners, limits).length === 0) return { ready: [], held: [] };
  if (c.overlapGate) holdOverlapped(touchLedgers(host, c.now));
  const rows = contenders(sql, unreadable);
  const { others, owners } = gateStates(host, rows);
  const holds = startHolds(c, rows);
  const startable = (at: number | null) =>
    selectToStart(
      others.filter((s) => {
        const hold = holds.get(s.issue);
        return hold === undefined || (at !== null && hold.at <= at);
      }),
      owners,
      limits,
    );
  // 先に空く待ちが、並びが後ろでも空いた枠に入れるように、空く時刻ごとに選ぶ
  const times = [...new Set([...holds.values()].map((h) => h.at))];
  return {
    ready: startable(null),
    held: times.flatMap((at) =>
      startable(at).flatMap((issue) => {
        const hold = holds.get(issue);
        return hold?.at === at ? [{ issue, ...hold }] : [];
      }),
    ),
  };
}

/** 順番に数える PR が閉じた出来事か */
function closedInOrder(pulls: PullLedger, pull: PrFact | undefined): boolean {
  if (pull?.kind !== "pull" || pull.open) return false;
  return pulls.awaitMark(pull.pr) !== null;
}

/** 出来事を受けると、枠の上限が増えていたか会話の PR が閉じたので待ちの重なりを、順番に数える PR が閉じたので次の 1 本を、判定し直しうるか */
export function mayRejudge(
  host: PlanHost,
  { overlapGate }: { overlapGate: boolean },
  { pull }: { pull?: PrFact },
): boolean {
  if (closedInOrder(host.pulls(), pull)) return true;
  if (!overlapGate) return false;
  if (limitsGrown(host.kv, planLimits(host))) return true;
  return pull !== undefined && closedCounted(host.pulls(), pull) !== null;
}

/** 合図の口と設定（src/director/plan.ts の PlanEngine） */
type WakeEngine = {
  settings(): { autoPickPerDay: number | null; overlapGate: boolean };
  signal(issue: number, cause: string, urgent: boolean, now: number, at?: number): void;
};

/**
 * only: 見直させる待ちを絞る。reviewed: 見直したばかりの待ち。空きに入るのに始まらなかったなら、控えに出ない理由で
 * 止まっているので、選び直さない（待ちどうしが起こし合い続けないため）
 */
export type Wake = {
  cause: string;
  now: number;
  at?: number;
  only?: (issue: number) => boolean;
  reviewed?: number;
};

/**
 * 枠の空きに入る待ちだけを見直させる（待ちを全部見直すと、待ちの数だけ GitHub を読み、読みの上限を使い切るため）。
 * 今は始められないものは、読まずに、空く時刻の合図だけを積む
 */
export function wakeWaiters(
  { sql, host, engine }: { sql: PlanSql; host: PlanHost; engine: WakeEngine },
  { cause, now, at, only = () => true, reviewed }: Wake,
): void {
  const { autoPickPerDay, overlapGate } = engine.settings();
  const context = { sql, host, autoPickPerDay, overlapGate, now };
  const { ready, held } = fittingWaiters(context);
  // 入る待ちがほかに無ければ、読めなかった待ちを読み直す（短い障害が直っても、毎時の突き合わせまで枠を空けたままにしない）。
  // 読めずに外したことの合図では読み直さない（外したばかりの待ちを、また読むため）
  if (ready.length === 0 && cause !== "unreadable")
    ready.push(...fittingWaiters(context, true).ready);
  if (reviewed !== undefined && ready.includes(reviewed)) return;
  for (const issue of ready.filter(only)) engine.signal(issue, cause, true, now, at);
  for (const h of held.filter((x) => only(x.issue)))
    engine.signal(h.issue, h.cause, h.urgent, now, h.at);
}

/** 人の PR がマージされたとき、GitHub が閉じる言葉の Issue を閉じ終えるのを待つ長さ（先に見直すと、済んだ調査を始めうる） */
const MERGED_CLOSE_MS = 60_000;

/**
 * 人の PR があるので止めている調査を、その PR の出来事で見直しに積む（閉じた・本文の閉じる言葉が消えたら始まる。毎時の突き合わせ
 * まで待たせない）。まだ止めるかは、見直しが決める。整えと実装の待ちは、今までどおり起こさない。積んだら true
 */
export function wakeHeld(
  sql: PlanSql,
  engine: Pick<WakeEngine, "signal">,
  pull: PrFact | undefined,
  now: number,
): boolean {
  if (pull?.kind !== "pull") return false;
  const query =
    "SELECT issue FROM plan_issues WHERE linked_hold = ? AND phase = 'research-wait' ORDER BY issue";
  const held = sql.exec<{ issue: number }>(query, pull.pr).toArray();
  const at = now + (pull.mergedAt === null ? 0 : MERGED_CLOSE_MS);
  for (const { issue } of held) engine.signal(issue, "linked-pull", true, now, at);
  return held.length > 0;
}
