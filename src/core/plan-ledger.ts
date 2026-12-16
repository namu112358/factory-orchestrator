/**
 * plan の台帳を、指揮の中で書き換える純関数（Issue #136）。plan（src/core/plan.ts）が出す「台帳に書くこと」をそのまま当てる
 * applyPlan と、GitHub からは読めないこと（起動した・取った・生存・終わり）を回の行に書く関数。時刻は引数で受ける。
 * GitHub も Cloudflare も読まない。
 */
import { selectToStart, type Owners } from "./gate.ts";
import { LABELS } from "./labels.ts";
import type { Observed } from "./observe.ts";
import type { OwnerAnswer } from "./owner.ts";
import {
  gateState,
  plan,
  type Ledger,
  type Plan,
  type PlanAction,
  type PlanOptions,
  type RunRow,
} from "./plan.ts";
import type { Limits } from "./ports.ts";
import type { DoneOutcome } from "./run.ts";
import type { IssueState, Job } from "./types.ts";

/** 空の台帳 */
export function emptyLedger(issue: number): Ledger {
  return { issue, runs: [], waits: [], heads: [], closedAt: null };
}

/** 最後に閉じた後の、終わっていない人待ちの行（いちばん新しいもの。無ければ -1） */
function currentWait(ledger: Ledger): number {
  const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
  for (let i = ledger.waits.length - 1; i >= 0; i--) {
    const w = ledger.waits[i];
    if (w.since > opened && w.releasedAt === null) return i;
  }
  return -1;
}

/** 今の人待ちの行があるか（最後に閉じた後で、まだ解いていない） */
export function waiting(ledger: Ledger): boolean {
  return currentWait(ledger) >= 0;
}

/** いちばん新しい回の番号（無ければ 0） */
export function lastRun(ledger: Ledger): number {
  return Math.max(0, ...ledger.runs.map((r) => r.run));
}

/**
 * plan の「すること」のうち、台帳に書くもの（fire・end-run・bind-pr・wait・unwait・label-cleared・see-head・close・tell）を、
 * そのまま当てる。
 * GitHub に書くもの（labels・status・field・ready）と stop-run は台帳を変えない。owner: 起動する回の持ち主
 */
export function applyPlan(
  ledger: Ledger,
  actions: readonly PlanAction[],
  now: number,
  owner: string | null = null,
): Ledger {
  const runs = ledger.runs.map((r) => ({ ...r }));
  const waits = ledger.waits.map((w) => ({ ...w }));
  const heads = ledger.heads.map((h) => ({ ...h }));
  let closedAt = ledger.closedAt;
  const view = (): Ledger => ({ issue: ledger.issue, runs, waits, heads, closedAt });
  for (const a of actions) {
    switch (a.type) {
      case "fire":
        runs.push({
          run: a.run,
          job: a.job,
          owner,
          pr: a.pr,
          sha: a.sha,
          requestedAt: now,
          firedAt: null,
          claimedAt: null,
          aliveAt: null,
          end: null,
          endedAt: null,
          madePr: null,
        });
        break;
      case "end-run": {
        const r = runs.find((x) => x.run === a.run);
        if (r && r.end === null) {
          r.end = a.end;
          r.endedAt = a.at;
        }
        break;
      }
      case "bind-pr": {
        const r = runs.find((x) => x.run === a.run);
        if (r) r.madePr = a.pr;
        break;
      }
      case "wait":
        waits.push({
          reason: a.reason,
          since: now,
          labelWrittenAt: a.labelWritten ? now : null,
          releasedAt: null,
          labelClearedAt: null,
          run: a.run,
          sha: a.sha,
          toldAt: null,
        });
        break;
      case "unwait": {
        const i = currentWait(view());
        if (i >= 0) {
          waits[i].releasedAt = now;
          if (a.labelCleared) waits[i].labelClearedAt = now;
        }
        break;
      }
      case "label-cleared":
        for (const w of waits) {
          if (w.since === a.since && w.releasedAt !== null && w.labelClearedAt === null) {
            w.labelClearedAt = now;
          }
        }
        break;
      case "see-head":
        if (!heads.some((h) => h.pr === a.pr && h.sha === a.sha)) {
          heads.push({ pr: a.pr, sha: a.sha, firstSeenAt: now });
        }
        break;
      case "close":
        closedAt = now;
        break;
      case "tell": {
        const i = currentWait(view());
        if (i >= 0) waits[i].toldAt = now;
        break;
      }
      default:
        break;
    }
  }
  return view();
}

/**
 * 起動する回の番号を、床（台帳を作った時に、その Issue で前に使っていた回の番号）より上にする。D1 の回の行（runs）と、
 * 指揮の取った記録（claims）で、前の回と重ならないため
 */
export function liftRuns(p: Plan, floor: number): Plan {
  if (floor <= 0) return p;
  return {
    ...p,
    actions: p.actions.map((a) =>
      a.type === "fire" && a.run <= floor ? { ...a, run: floor + 1 } : a,
    ),
  };
}

/** 回の行を 1 つ書き換える（無ければ台帳をそのまま返す） */
function patchRun(ledger: Ledger, run: number, patch: (r: RunRow) => RunRow | null): Ledger {
  const i = ledger.runs.findIndex((r) => r.run === run);
  if (i < 0) return ledger;
  const next = patch(ledger.runs[i]);
  if (next === null) return ledger;
  return { ...ledger, runs: ledger.runs.map((r, k) => (k === i ? next : r)) };
}

/** その回の起動を待っているか（回の行があり、仕事が合い、まだ終わらず、起動も取りもしていない） */
export function awaitingFire(ledger: Ledger, run: number, job: Job): boolean {
  const r = ledger.runs.find((x) => x.run === run);
  return !!r && r.job === job && r.end === null && r.firedAt === null && r.claimedAt === null;
}

/** 起動した（/fire が受けた）。起動を待っている回だけ */
export function fired(ledger: Ledger, run: number, job: Job, at: number): Ledger {
  if (!awaitingFire(ledger, run, job)) return ledger;
  return patchRun(ledger, run, (r) => ({ ...r, firedAt: at }));
}

/** 起動をあきらめた。起動を待っている回を「起動の失敗」で終える */
export function fireGaveUp(ledger: Ledger, run: number, job: Job, at: number): Ledger {
  if (!awaitingFire(ledger, run, job)) return ledger;
  return patchRun(ledger, run, (r) => ({ ...r, end: "fire-failed", endedAt: at }));
}

/**
 * 回を取る（`/claim`）。取れるのは、いちばん新しい回で、まだ終わらず、取られていないときだけ。起動の結果より先に届いたら、
 * 取った時刻を起動した時刻にもする。取れなければ null
 */
export function claimed(
  ledger: Ledger,
  run: number,
  at: number,
): { ledger: Ledger; job: Job } | null {
  const r = ledger.runs.find((x) => x.run === run);
  if (!r || run !== lastRun(ledger) || r.end !== null || r.claimedAt !== null) return null;
  return {
    job: r.job,
    ledger: patchRun(ledger, run, (x) => ({ ...x, claimedAt: at, firedAt: x.firedAt ?? at })),
  };
}

/** 生存の知らせ。取った回で、まだ終わっていなければ、最後の生存の時刻を進める */
export function alive(ledger: Ledger, run: number, at: number): Ledger {
  return patchRun(ledger, run, (r) =>
    r.claimedAt === null || r.end !== null ? null : { ...r, aliveAt: Math.max(r.aliveAt ?? 0, at) },
  );
}

/**
 * 終わりを受ける（`/done`）。stale: 回が無い・もう終わった（期限切れ・止めた・起動の失敗）・新しい回がある
 */
export function finished(
  ledger: Ledger,
  run: number,
  outcome: DoneOutcome,
  at: number,
): { ledger: Ledger; stale: boolean } {
  const r = ledger.runs.find((x) => x.run === run);
  if (!r || r.end !== null || run !== lastRun(ledger)) return { ledger, stale: true };
  return {
    ledger: patchRun(ledger, run, (x) => ({ ...x, end: outcome, endedAt: at })),
    stale: false,
  };
}

/**
 * 係が status:ready を外し終えた（ラベルの写しを書き終えた。Issue #155）。前の見直しが「人が進めている」で、このまとまりに
 * 係の回があるなら、係の回の PR がマージされて Issue が開いたままの、仕事のまとまりの終わり（plan が status:ready を外すのは、
 * ほかに閉じたときだけ）なので、ここで台帳のまとまりを閉じる。外し終えた後に人が付け直した status:ready は、次の見直しで
 * 新しいまとまりの合図として読む（もう一度外さない）。removed: 外したラベル・phase: 前の見直しの状態の名前
 */
export function readyCleared(
  ledger: Ledger,
  removed: readonly string[],
  phase: string | null,
  at: number,
): Ledger {
  const opened = ledger.closedAt ?? Number.NEGATIVE_INFINITY;
  const ran = ledger.runs.some((r) => r.requestedAt > opened);
  if (phase !== "human-driven" || !ran || !removed.includes(LABELS.ready)) return ledger;
  return { ...ledger, closedAt: at };
}

/**
 * `/owner` の答え（plan の台帳で）。セッションが取った回が、まだ終わらず（止めた・期限切れを含めて終わっていない）、
 * いちばん新しい回なら current、そうでなければ stale、回を取ったことが無ければ unknown。
 * 人が止めた回（stopped）は stale になり、セッションは外へ送る前に降りる（Issue #65 の降ろし方）
 */
export function ownerOfRun(
  claim: { run: number; outcome: string | null } | null,
  ledger: Ledger | null,
): OwnerAnswer {
  if (!claim) return "unknown";
  if (claim.outcome !== null || ledger === null) return "stale";
  const r = ledger.runs.find((x) => x.run === claim.run);
  if (!r || r.end !== null || claim.run !== lastRun(ledger)) return "stale";
  return "current";
}

/**
 * 1 つの Issue を、関門（人ごとの枠・全体の枠）を含めて決める。ほかの Issue は、指揮が前に導いた状態（others）で数える。
 * 待ち（関門の前）なら、待ちの順（waitingSince）を台帳の値にして、選ばれたら起動する（planAll と同じ数え方）。
 * held: その仕事の起動を待たせるか（起動の口の残りが少ない。Issue #238。core/fire-budget.ts）。待たせるなら、枠が空いていても
 * 起動せず、待ちのままにする
 */
export function planOne(
  ledger: Ledger,
  observed: Observed,
  now: number,
  others: readonly IssueState[],
  waitingSince: number,
  owners?: Owners,
  limits?: Limits,
  options: Omit<PlanOptions, "room"> = {},
  held: (job: Job) => boolean = () => false,
): Plan {
  const first = plan(ledger, observed, now, { ...options, room: false });
  if (first.job === null || held(first.job)) return first;
  const mine: IssueState = { ...gateState(first, ledger), waitingSince };
  const states = [...others.filter((s) => s.issue !== observed.issue), mine];
  const chosen = selectToStart(states, owners, limits);
  return chosen.includes(observed.issue)
    ? plan(ledger, observed, now, { ...options, room: true })
    : first;
}

/** plan の設定（どれも任意。秘密でない） */
export type PlanVars = {
  PLAN_COALESCE_MS?: string;
  PLAN_READS_PER_HOUR?: string;
  PLAN_WRITE_STATUS?: string;
  PLAN_CONFLICT_RECHECK_MS?: string;
};

/**
 * plan の設定の値。coalesceMs: 合図から見直すまで待つ長さ（同じ Issue の合図を 1 回の見直しにまとめる）・
 * readsPerHour: 1 時間に GitHub を読む回数の上限（超えたら、急がない見直しを次の時間帯に回す。急ぐ見直しは、この 2 倍で止める）・
 * writeStatus: Issue のステータスを書くか・
 * conflictRecheckMs: 衝突を読んだら GitHub が計算中だったとき、もう一度見直すまでの間（Issue #270）
 */
export type PlanSettings = {
  coalesceMs: number;
  readsPerHour: number;
  writeStatus: boolean;
  conflictRecheckMs: number;
};

export const DEFAULT_COALESCE_MS = 3_000;
/** 衝突が計算中だったとき、もう一度見直すまでの既定の間（Issue #270） */
export const DEFAULT_CONFLICT_RECHECK_MS = 45_000;
/** 衝突が計算中で続けて読み直す回数の上限（超えたら、毎時の突き合わせに任せる。Issue #270） */
export const MAX_CONFLICT_RECHECKS = 5;
export const DEFAULT_READS_PER_HOUR = 1_200;

const nonNegative = (raw: string | undefined, fallback: number): number => {
  const v = (raw ?? "").trim();
  if (!/^\d+$/.test(v)) return fallback;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : fallback;
};

/** 設定を読む。読めない値は既定 */
export function planSettings(vars: PlanVars): PlanSettings {
  return {
    coalesceMs: nonNegative(vars.PLAN_COALESCE_MS, DEFAULT_COALESCE_MS),
    readsPerHour: Math.max(1, nonNegative(vars.PLAN_READS_PER_HOUR, DEFAULT_READS_PER_HOUR)),
    writeStatus: vars.PLAN_WRITE_STATUS === "1",
    conflictRecheckMs: Math.max(
      1_000,
      nonNegative(vars.PLAN_CONFLICT_RECHECK_MS, DEFAULT_CONFLICT_RECHECK_MS),
    ),
  };
}

/**
 * 衝突が計算中だったときの読み直し（Issue #270）。pending: この見直しで衝突が計算中だった・done: 続けて読み直した回数。
 * 計算中でなければ数えを 0 に戻す。計算中なら、上限（MAX_CONFLICT_RECHECKS）までは delayMs 後にもう一度見直す（at）。
 * 上限に達したら読み直さない（毎時の突き合わせに任せる）
 */
export function conflictRecheck(
  pending: boolean,
  done: number,
  now: number,
  delayMs: number,
): { count: number; at: number | null } {
  if (!pending) return { count: 0, at: null };
  if (done >= MAX_CONFLICT_RECHECKS) return { count: done, at: null };
  return { count: done + 1, at: now + delayMs };
}
