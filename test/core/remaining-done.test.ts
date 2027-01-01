/** `/done` の remaining の読み（src/dispatch/core/run.ts）と、始めたときの控えを置く回（src/director/core/plan-ledger.ts の startOf） */
import assert from "node:assert/strict";
import { it } from "node:test";

import { applyPlan, emptyLedger, startOf } from "../../src/director/core/plan-ledger.ts";
import type { Ledger } from "../../src/director/core/plan.ts";
import { parseDoneInput } from "../../src/dispatch/core/run.ts";
import type { Job } from "../../src/flow/core/types.ts";

const LEFT = { criteria: ["A が動く"], next: "A を作る", files: ["src/a.ts"], human: false };
const done = (outcome: string, extra: object = {}) =>
  parseDoneInput({ issue: 7, run: 2, outcome, ...extra });

it("pr-created と fixed の残りを読む。送られなければ、項目を持たない", () => {
  for (const outcome of ["pr-created", "fixed"]) {
    const plain = { issue: 7, run: 2, outcome };
    assert.deepEqual(done(outcome, { remaining: LEFT }), { ...plain, remaining: LEFT });
    assert.deepEqual(done(outcome), plain);
  }
});

it("形が合わない・長すぎる残りは null にして、/done は受ける", () => {
  const long = { ...LEFT, next: "あ".repeat(65_536) };
  for (const remaining of [null, "A", [], {}, { ...LEFT, human: "false" }, long]) {
    assert.deepEqual(done("fixed", { remaining }), {
      issue: 7,
      run: 2,
      outcome: "fixed",
      remaining: null,
    });
  }
});

it("ほかの終わり方の残りは捨てる", () => {
  for (const outcome of ["blocked", "failed"]) {
    assert.deepEqual(done(outcome, { remaining: LEFT }), { issue: 7, run: 2, outcome });
  }
});

const fire = (ledger: Ledger, run: number, job: Job, at: number): Ledger =>
  applyPlan(ledger, [{ type: "fire", issue: 7, run, job, pr: null, sha: null }], at);

it("startOf: 最初の実装だけを、実装の始まりとする。出し直しと直しは数えず、まとまりが閉じたら数え直す", () => {
  const refined = fire(emptyLedger(7), 1, "refine", 10);
  assert.deepEqual(startOf(refined), { opens: true, implements: false });
  const first = fire(refined, 2, "implement", 20);
  assert.deepEqual(startOf(first), { opens: false, implements: true });
  for (const job of ["implement", "fix"] as const) {
    assert.deepEqual(startOf(fire(first, 3, job, 30)), { opens: false, implements: false });
  }
  const again = fire({ ...first, closedAt: 25 }, 3, "implement", 30);
  assert.deepEqual(startOf(again), { opens: true, implements: true });
  for (const none of [emptyLedger(7), { ...first, closedAt: 20 }]) {
    assert.deepEqual(startOf(none), { opens: false, implements: false }, "まとまりに回が無い");
  }
});
