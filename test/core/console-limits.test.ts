import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { slotOf, waitSlotOf } from "../../src/console/core/limits.ts";
import { gateState, type Plan } from "../../src/director/core/plan.ts";
import { occupiesSlot, slotKindOf } from "../../src/dispatch/core/slot.ts";
import { PHASES } from "../../src/flow/core/types.ts";

const LIVE = { mode: "live" };
const SCOPE = ["priority:p2", "risk:minor", "effort:low"];

describe("管理画面で、今どの数に入っているか（slotOf）", () => {
  it("どの状態でも、オーケストレーターの枠の数え方と同じ", () => {
    for (const phase of PHASES) {
      const plan = {
        issue: 1,
        phase,
        job: null,
        rank: 0,
        lane: "scope",
        actions: [],
      } as unknown as Plan;
      const state = gateState(plan, { runs: [], waits: [] } as never);
      // 待ちの状態は、台帳では仕事（job）が付いて待ちの番になり、枠を使わない
      const want = occupiesSlot(state) ? slotKindOf(state) : null;
      assert.equal(slotOf({ phase, labels: SCOPE }, LIVE), want, phase);
    }
  });

  it("リファインメントは見立てで分け、動かしていないリポジトリと台帳に無い Issue は数えない", () => {
    const refining = { phase: "refining", labels: ["priority:p1"] } as const;
    assert.equal(slotOf({ ...refining, labels: [...refining.labels] }, LIVE), "refine-priority");
    assert.equal(
      slotOf({ ...refining, labels: ["priority:p1", "risk:severe", "effort:low"] }, LIVE),
      "refine-priority",
    );
    for (const mode of ["shadow", "paused"]) {
      assert.equal(slotOf({ phase: "implementing", labels: [] }, { mode }), null, mode);
    }
    assert.equal(slotOf({ phase: null, labels: [] }, LIVE), null);
  });
});

describe("着手を待っている Issue が、始まるとどの数に入るか（waitSlotOf）", () => {
  it("着手の待ちだけに入り、オーケストレーターの種類の分け方と同じ", () => {
    for (const phase of PHASES) {
      const refine = phase === "refine-wait" || phase === "research-wait";
      const waiting = phase === "research-wait" ? "research" : "refine";
      const job = refine ? waiting : "implement";
      const plan = { issue: 1, phase, job, rank: 0, lane: "scope", actions: [] } as unknown as Plan;
      const state = gateState(plan, { runs: [], waits: [] } as never);
      const want = refine || phase === "implement-wait" ? slotKindOf(state) : null;
      assert.equal(waitSlotOf({ phase, labels: SCOPE }, LIVE), want, phase);
    }
  });

  it("リファインメントは見立てで分け、動かしていないリポジトリでは答えない", () => {
    const waiting = { phase: "refine-wait", labels: [] } as {
      phase: "refine-wait";
      labels: string[];
    };
    assert.equal(waitSlotOf(waiting, LIVE), "refine-priority");
    assert.equal(waitSlotOf(waiting, { mode: "shadow" }), null);
  });
});
