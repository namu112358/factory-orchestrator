/** 見直しのテストの台（test/core/support/plan-fixtures.ts）の afterLedger が、することを台帳にどう当てるか */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Ledger, Plan, PlanAction } from "../../src/director/core/plan.ts";
import { afterLedger, HOUR, ISSUE, ledger, run, T0, waitRow } from "./support/plan-fixtures.ts";

const NOW = T0 + 5 * HOUR;

const planOf = (actions: PlanAction[]): Plan => ({
  issue: ISSUE,
  phase: "refine-wait",
  wait: null,
  job: null,
  actions,
  nextAt: null,
  rank: 0,
  lane: "scope",
  auto: false,
  blockedBy: 0,
  excluded: false,
  parked: false,
});

const after = (l: Ledger, ...actions: PlanAction[]): Ledger => afterLedger(l, planOf(actions), NOW);

describe("afterLedger", () => {
  it("bind-pr は、番号の合う回だけに PR を結ぶ", () => {
    const [first, second] = [run({ run: 1, job: "implement" }), run({ run: 2, job: "implement" })];
    const next = after(ledger([first, second]), { type: "bind-pr", issue: ISSUE, run: 2, pr: 20 });
    assert.deepEqual(next.runs, [first, { ...second, madePr: 20 }]);
  });

  it("unwait は、もう解いた人待ちを変えない", () => {
    const released = waitRow({ reason: "answer", since: T0, releasedAt: T0 + HOUR });
    const open = waitRow({ reason: "answer", since: T0 + 2 * HOUR });
    const next = after(ledger([], [released, open]), {
      type: "unwait",
      issue: ISSUE,
      labelCleared: true,
    });
    assert.deepEqual(next.waits, [released, { ...open, releasedAt: NOW, labelClearedAt: NOW }]);
  });

  it("渡した台帳は書き換えない", () => {
    const given = ledger(
      [run({ run: 1, job: "implement" })],
      [waitRow({ reason: "answer", since: T0 })],
    );
    const before = structuredClone(given);
    const next = after(
      given,
      { type: "end-run", issue: ISSUE, run: 1, end: "expired", at: NOW },
      { type: "bind-pr", issue: ISSUE, run: 1, pr: 20 },
      { type: "fire", issue: ISSUE, run: 2, job: "fix", pr: 20, sha: "b2" },
      { type: "tell", issue: ISSUE, missing: [] },
      { type: "unwait", issue: ISSUE, labelCleared: true },
      { type: "wait", issue: ISSUE, reason: "answer", labelWritten: true, run: 2, sha: "b2" },
      { type: "see-head", issue: ISSUE, pr: 20, sha: "b2" },
      { type: "close", issue: ISSUE },
    );
    assert.deepEqual(given, before);
    assert.deepEqual(
      [next.runs.length, next.waits.length, next.heads.length, next.closedAt],
      [2, 2, 2, NOW],
    );
  });
});
