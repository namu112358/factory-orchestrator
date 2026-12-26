import {
  type HeadRow,
  type Ledger,
  type Plan,
  type PlanAction,
  plan,
  type RunRow,
  type WaitRow,
} from "../../../src/director/core/plan.ts";
import { LABELS } from "../../../src/flow/core/labels.ts";
import type { Check, Observed, ObservedPull } from "../../../src/github/core/observe.ts";

export const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const ISSUE = 7;

export const check = (state: Check["state"], completedAt: number | null = null): Check => ({
  state,
  completedAt,
});
export const PASS = (at: number) => check("success", at);
export const FAIL = (at: number) => check("failure", at);
export const PENDING = check("pending");

/** 人が付ける合図 */
export const GO = [LABELS.implement];
export const WORKING = [...GO, LABELS.working];

export function pull(o: Partial<ObservedPull> = {}): ObservedPull {
  return {
    number: 20,
    state: "open",
    draft: true,
    headSha: "a1",
    closedAt: null,
    ci: PENDING,
    review: PENDING,
    changesRequestedAt: null,
    conflict: false,
    reopenedAt: null,
    conflictPending: false,
    queueFailed: false,
    queueLeft: false,
    behind: false,
    ...o,
  };
}

export function observed(o: Partial<Observed> = {}): Observed {
  return {
    issue: ISSUE,
    open: true,
    closedAt: null,
    labels: [],
    assignees: [],
    status: null,
    fields: {},
    pull: null,
    authorTrust: "trusted",
    ...o,
  };
}

export function run(o: Partial<RunRow> & Pick<RunRow, "run" | "job">): RunRow {
  return {
    owner: null,
    pr: null,
    sha: null,
    requestedAt: T0,
    firedAt: T0,
    claimedAt: T0 + MIN,
    aliveAt: null,
    end: null,
    endedAt: null,
    madePr: null,
    ...o,
  };
}

export function waitRow(o: Partial<WaitRow> & Pick<WaitRow, "reason" | "since">): WaitRow {
  return {
    labelWrittenAt: o.since + MIN,
    releasedAt: null,
    labelClearedAt: o.releasedAt ?? null,
    run: null,
    sha: null,
    toldAt: null,
    ...o,
  };
}

export const ledger = (
  runs: RunRow[] = [],
  waits: WaitRow[] = [],
  o: { heads?: HeadRow[]; closedAt?: number | null } = {},
): Ledger => ({
  issue: ISSUE,
  runs,
  waits,
  heads: o.heads ?? [{ pr: 20, sha: "a1", firstSeenAt: T0 + 30 * MIN }],
  closedAt: o.closedAt ?? null,
});

/** AI が作った PR */
export const implemented = (at = T0): RunRow =>
  run({
    run: 1,
    job: "implement",
    requestedAt: at,
    end: "pr-created",
    endedAt: at + 30 * MIN,
    madePr: 20,
  });

export const types = (p: Plan) => p.actions.map((a) => a.type);
export const fires = (p: Plan) => p.actions.filter((a) => a.type === "fire");
export const firstOf = <K extends PlanAction["type"]>(p: Plan, type: K) =>
  p.actions.find((a): a is Extract<PlanAction, { type: K }> => a.type === type);

/** plan のすることのうち、GitHub への書き込みを当てた後の姿（ラベル・ステータス・Ready） */
export function afterWrites(o: Observed, p: Plan): Observed {
  let labels = [...o.labels];
  let status = o.status;
  let ready = false;
  for (const a of p.actions) {
    if (a.type === "labels") labels = [...labels.filter((l) => !a.remove.includes(l)), ...a.add];
    if (a.type === "status") status = { name: a.name, category: a.category };
    if (a.type === "ready") ready = true;
  }
  return { ...o, labels, status, pull: ready && o.pull ? { ...o.pull, draft: false } : o.pull };
}

/** ラベルを書き終えた時刻も、now にする */
export function afterLedger(l: Ledger, p: Plan, now: number): Ledger {
  let runs = [...l.runs];
  let waits = [...l.waits];
  const heads = [...l.heads];
  let closedAt = l.closedAt;
  for (const a of p.actions) {
    if (a.type === "fire") {
      runs.push(
        run({
          run: a.run,
          job: a.job,
          pr: a.pr,
          sha: a.sha,
          requestedAt: now,
          firedAt: now,
          claimedAt: null,
        }),
      );
    }
    if (a.type === "end-run")
      runs = runs.map((r) => (r.run === a.run ? { ...r, end: a.end, endedAt: a.at } : r));
    if (a.type === "bind-pr")
      runs = runs.map((r) => (r.run === a.run ? { ...r, madePr: a.pr } : r));
    // 人待ちを解き、理由のラベルを外し終えた（書き込みを当てた）
    if (a.type === "unwait")
      waits = waits.map((w) =>
        w.releasedAt === null ? { ...w, releasedAt: now, labelClearedAt: now } : w,
      );
    if (a.type === "wait") {
      waits.push(
        waitRow({ reason: a.reason, since: now, labelWrittenAt: now, run: a.run, sha: a.sha }),
      );
    }
    if (a.type === "tell")
      waits = waits.map((w) => (w.releasedAt === null ? { ...w, toldAt: now } : w));
    if (a.type === "see-head") heads.push({ pr: a.pr, sha: a.sha, firstSeenAt: now });
    if (a.type === "close") closedAt = now;
  }
  return { ...l, runs, waits, heads, closedAt };
}

/** 1 回見直して、すべて書いた後の台帳と姿 */
export function step(l: Ledger, o: Observed, now: number) {
  const p = plan(l, o, now);
  return { p, ledger: afterLedger(l, p, now), observed: afterWrites(o, p) };
}
