/**
 * 題と本文のチェック（pr-title・issue-link）だけを直した回は、頭の commit を替えずに終わる。その後に同じ頭でほかが落ちたら、
 * 待たずに次の直しを 1 回だけ頼む。GitHub の答え（check-runs）から、起動と台帳までを通して確かめる
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import { plan, type Ledger, type Plan, type RunRow } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { AI_DEADLINE_MS, BODY_CHECKS, MAX_FIXES } from "../../src/flow/core/rules.ts";
import type { RunEnd } from "../../src/flow/core/types.ts";
import {
  needsConflictRead,
  observe,
  type Observed,
  type ObservedPull,
} from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 28, 0, 0, 0);
const MIN = 60_000;
const NOW = T0 + 60 * MIN;
const ISSUE = 7;
const HEAD = "a1";

type Result = "success" | "failure" | "pending";
type Checks = { check?: Result; body?: Result; review?: Result };

const checkRun = (name: string, result: Result, slug: string) => ({
  name,
  status: result === "pending" ? "in_progress" : "completed",
  conclusion: result === "pending" ? null : result,
  started_at: new Date(T0).toISOString(),
  app: { slug },
});

/** 題か本文のチェック（name）と、check・レビューの合否が付いた PR を、GitHub の答えから読む */
function seen(name: string, checks: Checks = {}, more: Partial<ObservedPull> = {}): Observed {
  const repo = { full_name: "owner/repo", id: 1 };
  const { check = "success", body = "success", review = "success" } = checks;
  const observed = observe({
    issue: {
      number: ISSUE,
      state: "open",
      labels: [{ name: LABELS.implement }, { name: LABELS.working }],
    },
    pulls: [
      {
        number: 20,
        state: "open",
        draft: true,
        head: { ref: `claude/issue-${ISSUE}`, sha: HEAD, repo },
        base: { repo },
      },
    ],
    checks: {
      check_runs: [
        checkRun("check", check, "github-actions"),
        checkRun(name, body, "github-actions"),
        checkRun("pullfrog-approval", review, "pullfrog"),
      ],
    },
  });
  assert.ok(observed?.pull);
  return { ...observed, pull: { ...observed.pull, ...more } };
}

const run = (o: Partial<RunRow> & Pick<RunRow, "run" | "job">): RunRow => ({
  owner: null,
  pr: 20,
  sha: HEAD,
  requestedAt: T0,
  firedAt: T0,
  claimedAt: T0,
  aliveAt: null,
  end: "fixed",
  endedAt: T0 + 30 * MIN,
  madePr: null,
  ...o,
});

const ledgerOf = (...runs: RunRow[]): Ledger => ({
  ...emptyLedger(ISSUE),
  runs: [
    run({ run: 1, job: "implement", pr: null, sha: null, end: "pr-created", madePr: 20 }),
    ...runs,
  ],
  heads: [{ pr: 20, sha: HEAD, firstSeenAt: T0 + 30 * MIN }],
});

const firedJobs = (p: Plan) => p.actions.flatMap((a) => (a.type === "fire" ? [a.job] : []));

/** 見直して台帳に書く */
function step(ledger: Ledger, observed: Observed, now = NOW) {
  const p = plan(ledger, observed, now);
  return { p, jobs: firedJobs(p), ledger: applyPlan(ledger, p.actions, now) };
}

/** 最後の回を終える */
const end = (ledger: Ledger, how: RunEnd, now = NOW): Ledger => ({
  ...ledger,
  runs: ledger.runs.map((r, i) =>
    i === ledger.runs.length - 1 ? { ...r, claimedAt: now, end: how, endedAt: now } : r,
  ),
});

/** 最後の回を、起動して取ったところにする（終わりは知らせていない） */
const claimed = (ledger: Ledger): Ledger => ({
  ...ledger,
  runs: ledger.runs.map((r) => (r.end === null ? { ...r, firedAt: NOW, claimedAt: NOW } : r)),
});

/** 題か本文のチェックだけが落ちて頼んだ直しが、頭を替えずに終わったところ */
function bodyFixed(name: string): Ledger {
  const asked = step(ledgerOf(), seen(name, { body: "failure" }));
  assert.deepEqual(asked.jobs, ["fix"]);
  return end(asked.ledger, "fixed");
}

/** 本文を直した後に、同じ頭で起きる失敗 */
const LATER: readonly (readonly [string, Checks, Partial<ObservedPull>])[] = [
  ["ほかの検査", { check: "failure" }, {}],
  ["レビュー", { review: "failure" }, {}],
  ["変更の要求", {}, { changesRequestedAt: T0 }],
  ["土台との衝突", {}, { conflict: true }],
  ["列のテスト", {}, { queueFailed: true, queueLeft: true }],
  ["本文が落ちたままの衝突", { body: "failure" }, { conflict: true }],
];

for (const name of BODY_CHECKS) {
  describe(`${name} だけを直した後（頭の commit は同じ）`, () => {
    for (const [what, checks, more] of LATER) {
      it(`${what}で落ちたら、待たずに直しを 1 回だけ頼む`, () => {
        const later = seen(name, checks, more);
        const next = step(bodyFixed(name), later);
        assert.deepEqual(next.jobs, ["fix"]);
        const again = step(end(next.ledger, "fixed"), later);
        assert.deepEqual(again.jobs, []);
        assert.equal(again.p.phase, "review-wait");
      });
    }

    it("落ちたままなら、頼み直さない", () => {
      const still = step(bodyFixed(name), seen(name, { body: "failure" }));
      assert.deepEqual(still.jobs, []);
      assert.equal(still.p.phase, "review-wait");
    });

    it("例外で頼んだ回の後に、また本文が落ちても、同じ頭には頼まない", () => {
      const next = step(bodyFixed(name), seen(name, { check: "failure" }));
      const again = step(end(next.ledger, "fixed"), seen(name, { body: "failure" }));
      assert.deepEqual(again.jobs, []);
    });

    it("ほかの検査も落ちていて頼んだ回の後は、同じ頭に頼まない", () => {
      const both = step(ledgerOf(), seen(name, { body: "failure", check: "failure" }));
      assert.deepEqual(both.jobs, ["fix"]);
      const next = step(end(both.ledger, "fixed"), seen(name, { check: "failure" }));
      assert.deepEqual(next.jobs, []);
    });

    it("期限切れで出し直した回も印を継ぎ、その後にほかが落ちたら頼む", () => {
      const asked = step(ledgerOf(), seen(name, { body: "failure" }));
      const late = NOW + AI_DEADLINE_MS + MIN;
      const reissued = step(claimed(asked.ledger), seen(name, { check: "pending" }), late);
      assert.deepEqual(reissued.jobs, ["fix"]);
      assert.equal(reissued.ledger.runs.at(-2)?.end, "expired");
      const next = step(
        end(reissued.ledger, "fixed", late),
        seen(name, { check: "failure" }),
        late,
      );
      assert.deepEqual(next.jobs, ["fix"]);
    });

    it("出し直すときにほかが落ちていれば、印を付けない（同じ失敗に頼み直さない）", () => {
      const asked = step(ledgerOf(), seen(name, { body: "failure" }));
      const late = NOW + AI_DEADLINE_MS + MIN;
      const later = seen(name, { check: "failure" });
      const reissued = step(claimed(asked.ledger), later, late);
      assert.deepEqual(reissued.jobs, ["fix"]);
      assert.deepEqual(step(end(reissued.ledger, "fixed", late), later, late).jobs, []);
    });
  });
}

describe("直しの上限と、印の無い行", () => {
  const spent = (count: number) =>
    Array.from({ length: count }, (_, i) => run({ run: i + 2, job: "fix", sha: `old${i}` }));
  const review = seen("issue-link", { review: "failure" });

  it("印の付いた回で MAX_FIXES に届いたら、直しは増やさず、見直しに回す。見直しも使い切っていれば人待ち", () => {
    const marked = run({ run: MAX_FIXES + 1, job: "fix", bodyOnly: true });
    const runs = [...spent(MAX_FIXES - 1), marked];
    assert.deepEqual(step(ledgerOf(...runs), review).jobs, ["reassess"]);
    const reassessed = run({ run: MAX_FIXES + 2, job: "reassess", bodyOnly: true });
    const limited = step(ledgerOf(...runs, reassessed), review);
    assert.deepEqual(limited.jobs, []);
    assert.equal(limited.p.wait, "fix-limit");
  });

  it("人が上限を解いて頼んだ本文の直しの後は、人に聞かずに同じ頭へ頼まない", () => {
    const reassessed = run({ run: MAX_FIXES + 2, job: "reassess", sha: "old" });
    const used = ledgerOf(...spent(MAX_FIXES), reassessed);
    const body = seen("issue-link", { body: "failure" });
    const limited = step(used, body);
    assert.equal(limited.p.wait, "fix-limit");
    const waits = limited.ledger.waits.map((w) => ({
      ...w,
      labelWrittenAt: NOW,
      releasedAt: NOW,
      labelClearedAt: NOW,
    }));
    const released = step({ ...limited.ledger, waits }, body);
    assert.deepEqual(released.jobs, ["fix"]);
    assert.deepEqual(step(end(released.ledger, "fixed"), review).jobs, []);
  });

  it("印の無い回（前の版の行）は、今までどおり同じ頭に 2 度頼まない", () => {
    assert.deepEqual(step(ledgerOf(run({ run: 2, job: "fix" })), review).jobs, []);
  });
});

describe("土台との衝突の読み（needsConflictRead）", () => {
  const reads = (checks: Checks, more: Partial<ObservedPull> = {}) =>
    needsConflictRead(seen("pr-title", checks, more).pull);

  it("落ちたのが題か本文のチェックだけなら読む。ほかも落ちていれば読まない", () => {
    assert.equal(reads({ body: "failure" }), true);
    assert.equal(reads({ body: "failure", review: "pending" }), true);
    assert.equal(reads({ body: "failure", check: "failure" }), false);
    assert.equal(reads({ body: "failure", review: "failure" }), false);
    assert.equal(reads({ body: "failure" }, { changesRequestedAt: T0 }), false);
  });
});
