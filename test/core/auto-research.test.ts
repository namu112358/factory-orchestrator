/** 整えの回の、調査に回す頼み（/done の research） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { canAutoResearch, researchAskOf } from "../../src/director/core/auto-research.ts";
import { plan } from "../../src/director/core/plan.ts";
import { parseDoneInput } from "../../src/dispatch/core/run.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { ledger, MIN, observed, run, T0 } from "./support/plan-fixtures.ts";

const refine = { run: 1, job: "refine" } as const;
const research = { run: 2, job: "research" } as const;
const issue = { open: true, pull: null, labels: [] as string[] };
const wide = { line: "wide", runs: [refine] } as const;

describe("調査に回す頼みの扱い", () => {
  it("広い上限で、まだ調べていなければ調査に回し、標準の上限なら人に渡す", () => {
    assert.equal(researchAskOf(1, issue, wide), "research");
    assert.equal(researchAskOf(1, issue, { ...wide, line: "auto" }), "human");
  });

  it("前に調査の回があれば、人に渡す", () => {
    const runs = [research, { ...refine, run: 3 }];
    assert.equal(researchAskOf(3, issue, { line: "wide", runs }), "human");
    assert.equal(canAutoResearch("wide", runs), false);
  });

  it("人が合図か next:human を付けた・閉じた・PR がある・次の回が始まったなら、頼みを消すだけにする", () => {
    for (const label of [LABELS.research, LABELS.refine, LABELS.implement, LABELS.human]) {
      assert.equal(researchAskOf(1, { ...issue, labels: [label] }, wide), "drop", label);
    }
    assert.equal(researchAskOf(1, { ...issue, open: false }, wide), "drop");
    assert.equal(researchAskOf(1, { ...issue, pull: {} }, wide), "drop");
    assert.equal(researchAskOf(1, issue, { line: "wide", runs: [refine, research] }), "drop");
  });
});

describe("頼みの後の、次の仕事", () => {
  const after = (toResearch: boolean, labels: string[] = []) => {
    const ended = { end: "refined-interactive", endedAt: T0 + MIN, toResearch } as const;
    const at = T0 + 2 * MIN;
    return plan(ledger([run({ ...refine, ...ended })]), observed({ labels }), at, { room: false });
  };

  it("合図が無ければ調査を待ち、人の合図があればそちらに従う", () => {
    assert.deepEqual([after(true).phase, after(true).job], ["research-wait", "research"]);
    assert.equal(after(true, [LABELS.implement]).job, "implement");
    assert.equal(after(false).phase, "human-driven");
  });
});

describe("/done の research", () => {
  const seen = { risk: "risk:minor", effort: "effort:low", priority: "priority:p2" };
  const done = (outcome: string, more: object) =>
    parseDoneInput({ issue: 7, run: 1, outcome, ...seen, ...more });

  it("refined-interactive の true だけを受け、ほかは断る", () => {
    assert.equal(done("refined-interactive", { research: true })?.research, true);
    assert.equal(done("refined-interactive", {})?.research, undefined);
    assert.equal(done("refined-interactive", { research: "yes" }), null);
    for (const outcome of ["refined", "blocked"]) {
      assert.equal(done(outcome, { research: true }), null, outcome);
    }
  });
});
