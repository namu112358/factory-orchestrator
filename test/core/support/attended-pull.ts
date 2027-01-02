/** 会話で進めた PR の期限のテスト（attended-stuck・attended-left）が使う、チェック・PR・見直しの部品 */
import assert from "node:assert/strict";

import { applyPlan } from "../../../src/director/core/plan-ledger.ts";
import { type Ledger, plan } from "../../../src/director/core/plan.ts";
import { LABELS } from "../../../src/flow/core/labels.ts";
import { ROUTINE_PR_AUTHOR } from "../../../src/flow/core/rules.ts";
import { readAttended } from "../../../src/github/core/attended.ts";
import type { Observed, ObservedPull } from "../../../src/github/core/observe.ts";

export const T0 = Date.UTC(2026, 11, 30);
export const HOUR = 60 * 60_000;
export const HEAD = "a".repeat(40);
export const PR = 900;
export const HELP = [LABELS.help];

type Of = { slug?: string; min?: number };
/** conclusion が null なら流れている途中 */
export const check = (
  name: string,
  conclusion: string | null,
  { slug = "github-actions", min = 0 }: Of = {},
) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  app: { slug },
  started_at: new Date(T0 + min * 60_000).toISOString(),
  completed_at: conclusion === null ? null : new Date(T0 + (min + 1) * 60_000).toISOString(),
});
export type Run = ReturnType<typeof check>;

export const NAMED = [check("check", "success"), check("pr-title", "success")];
export const REVIEW = check("pullfrog-approval", "success", { slug: "pullfrog" });
export const GREEN = [...NAMED, REVIEW];

/** more: 読んだ後の姿に重ねるもの。over: GitHub の答えに重ねるもの */
export const attendedPull = (
  more: Partial<ObservedPull>,
  labels: string[] = [],
  over: Record<string, unknown> = {},
): Observed => {
  const o = readAttended({
    number: PR,
    state: "open",
    draft: true,
    user: { login: ROUTINE_PR_AUTHOR },
    head: { ref: "someone/thread-x", sha: HEAD, repo: { full_name: "o/r" } },
    base: { ref: "main", repo: { full_name: "o/r" } },
    labels: labels.map((name) => ({ name })),
    mergeable: true,
    mergeable_state: "clean",
    ...over,
  });
  assert.ok(o?.pull);
  return { ...o, pull: { ...o.pull, ...more } };
};

export const step = (l: Ledger, o: Observed, now: number) => {
  const p = plan(l, o, now, { room: true });
  return { p, next: applyPlan(l, p.actions, now) };
};
export const waits = (p: { actions: readonly { type: string }[] }) =>
  p.actions.filter((a) => a.type === "wait").length;
/** ラベルを書き終えた */
export const written = (l: Ledger, at: number): Ledger => ({
  ...l,
  waits: l.waits.map((w) => ({ ...w, labelWrittenAt: at })),
});
