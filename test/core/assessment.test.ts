/**
 * リファインメントの見立て（危険度・手間・優先度）: `/done` の形と、ラベルを種類ごとに 1 つにそろえる差分
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isLabelSync } from "../../src/dispatch/core/dispatch.ts";
import { parseDoneInput } from "../../src/dispatch/core/run.ts";
import {
  assessDiff,
  assessedLabels,
  encodeAssessment,
  heavierOf,
  HUMAN_PRIORITY,
  wroteAssessment,
} from "../../src/flow/core/assessment.ts";
import { FLOW } from "../../src/flow/core/flow.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { DONE_OUTCOMES } from "../../src/flow/core/types.ts";

const seen = { risk: "risk:moderate", effort: "effort:low", priority: "priority:p2" } as const;
const pending = encodeAssessment(seen);

describe("2 つの見立ての重いほう", () => {
  it("危険度と手間は別々に重いほうを採り、優先度はリファインメントのまま", () => {
    const opinion = { risk: "risk:severe", effort: "effort:low", priority: "priority:p1" } as const;
    const refined = { risk: "risk:minor", effort: "effort:high", priority: "priority:p3" } as const;
    const heavier = { risk: "risk:severe", effort: "effort:high", priority: "priority:p3" };
    assert.deepEqual(heavierOf(refined, opinion), heavier);
    assert.deepEqual(heavierOf(opinion, refined), { ...heavier, priority: "priority:p1" });
  });
});

describe("/done の見立て", () => {
  for (const outcome of ["refined", "refined-interactive"] as const) {
    const done = { issue: 7, run: 1, outcome };

    it(`${outcome}: 3 つそろっていれば持つ`, () => {
      assert.deepEqual(parseDoneInput({ ...done, ...seen }), { ...done, assessment: seen });
    });

    it(`${outcome}: どれかが無い・一覧に無い・種類が違う・p0 なら受けない`, () => {
      assert.equal(parseDoneInput(done), null);
      for (const kind of ["risk", "effort", "priority"] as const) {
        for (const bad of [undefined, null, "", "moderate", `${kind}:unknown`, "type:epic", 1]) {
          const body = { ...done, ...seen, [kind]: bad };
          assert.equal(parseDoneInput(body), null, `${kind}=${String(bad)}`);
        }
      }
      assert.equal(parseDoneInput({ ...done, ...seen, risk: "effort:low" }), null);
      assert.equal(parseDoneInput({ ...done, ...seen, priority: "priority:p0" }), null);
    });
  }

  it("ほかの終わり方は、見立てが無くても受け、付いていても捨てる", () => {
    for (const outcome of DONE_OUTCOMES.filter((o) => !o.startsWith("refined"))) {
      const done = { issue: 7, run: 1, outcome };
      assert.deepEqual(parseDoneInput(done), done, outcome);
      assert.deepEqual(parseDoneInput({ ...done, ...seen }), done, outcome);
      assert.deepEqual(parseDoneInput({ ...done, risk: "x" }), done, outcome);
    }
  });
});

describe("assessDiff: 種類ごとに 1 つにそろえる", () => {
  it("無ければ付け、同じ種類の別のラベルは、2 つ付いていても外す。ほかのラベルには触らない", () => {
    assert.deepEqual(assessDiff(pending, []), { add: Object.values(seen), remove: [] });
    const labels = ["bug", "risk:minor", "risk:severe", "effort:low", "effort:high", "priority:p1"];
    const diff = assessDiff(pending, labels);
    assert.deepEqual(diff, {
      add: ["risk:moderate", "priority:p2"],
      remove: ["risk:minor", "risk:severe", "effort:high", "priority:p1"],
    });
    const after = assessedLabels(labels, diff);
    assert.deepEqual(after, ["bug", "effort:low", "risk:moderate", "priority:p2"]);
    assert.deepEqual(assessDiff(pending, after), { add: [], remove: [] });
  });

  it("priority:p0 が付いていれば、優先度は付けも外しもしない（危険度と手間は書く）", () => {
    assert.deepEqual(assessDiff(pending, [HUMAN_PRIORITY, "priority:p3", "risk:minor"]), {
      add: ["risk:moderate", "effort:low"],
      remove: ["risk:minor"],
    });
  });

  it("控えが無ければ何もしない", () => {
    assert.deepEqual(assessDiff(null, ["risk:minor", "risk:severe"]), { add: [], remove: [] });
  });
});

describe("見立てのラベルの写し", () => {
  const sync = { issue: 7, seq: 1, add: ["risk:moderate"], remove: ["risk:minor"] };

  it("受け手は見立てのラベルを受け、priority:p0 と実装しない種類は受けない", () => {
    assert.ok(isLabelSync(sync));
    for (const name of [HUMAN_PRIORITY, "type:epic", "bug"]) {
      assert.ok(!isLabelSync({ ...sync, add: [name] }), name);
      assert.ok(!isLabelSync({ ...sync, remove: [name] }), name);
    }
  });

  it("番のラベルだけの写しは、確定を書いたものと読まない", () => {
    assert.ok(wroteAssessment([LABELS.working, "effort:low"]));
    assert.ok(!wroteAssessment([LABELS.working, LABELS.implement]));
  });

  it("人だけの優先度は flow.json にある", () => {
    assert.ok(FLOW.triage.some((t) => t.name === HUMAN_PRIORITY && t.rank === 0));
  });
});
