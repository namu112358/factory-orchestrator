import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ledgerOf, phaseOfState, shadowBatch } from "../../src/core/plan-shadow.ts";
import { AI_DEADLINE_MS, START_DEADLINE_MS } from "../../src/core/rules.ts";
import { initialState } from "../../src/core/turn.ts";
import type { IssueState } from "../../src/core/types.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const state = (o: Partial<IssueState>): IssueState => ({ ...initialState(5), ...o });
const rows = {
  issue: 5,
  state: null,
  fires: [],
  claims: [],
  human: null,
  labelWrittenAt: null,
  runOwner: null,
  heads: [],
};

describe("影の台帳の写し（今の台帳 → plan の台帳）", () => {
  it("起動の記録と取った記録から回の行を作り、終わり方の無い前の回は、次の回で期限切れとする", () => {
    const l = ledgerOf({
      ...rows,
      state: state({
        turn: "ai",
        run: 2,
        claimed: true,
        work: "implement",
        deadline: T0 + 40 * MIN,
      }),
      fires: [
        { run: 1, job: "implement", status: "fired", startedAt: T0, updatedAt: T0 + MIN },
        {
          run: 2,
          job: "implement",
          status: "fired",
          startedAt: T0 + 20 * MIN,
          updatedAt: T0 + 21 * MIN,
        },
      ],
      claims: [{ run: 2, job: "implement", claimedAt: T0 + 22 * MIN, outcome: null, doneAt: null }],
      runOwner: "someone",
    });
    assert.deepEqual(
      l.runs.map((r) => [r.run, r.end, r.endedAt, r.claimedAt, r.aliveAt, r.owner]),
      [
        [1, "expired", T0 + 20 * MIN, null, null, null],
        [2, null, null, T0 + 22 * MIN, T0 + 40 * MIN - AI_DEADLINE_MS, "someone"],
      ],
    );
  });

  it("起動の記録が無い今の回（影のとき）は、期限から頼んだ時刻を戻して作る。外の番には PR を作った実装の回を置く", () => {
    const ai = ledgerOf({
      ...rows,
      state: state({ turn: "ai", run: 1, deadline: T0 + START_DEADLINE_MS }),
    });
    assert.deepEqual(
      ai.runs.map((r) => [r.run, r.job, r.requestedAt]),
      [[1, "implement", T0]],
    );
    const outside = ledgerOf({ ...rows, state: state({ turn: "outside", run: 1, deadline: T0 }) });
    assert.deepEqual(
      outside.runs.map((r) => [r.run, r.job, r.end]),
      [
        [0, "implement", "pr-created"],
        [1, "rereview", null],
      ],
    );
  });

  it("人の番の入りを人待ちの行にする（係のラベルを書き終えた時刻つき。人が自分で移したものは人が止めた）", () => {
    const human = state({ turn: "human", run: 1 });
    const l = ledgerOf({
      ...rows,
      state: human,
      human: { reason: "help", since: T0 },
      labelWrittenAt: T0 + MIN,
    });
    assert.deepEqual(l.waits, [
      {
        reason: "routine-failed",
        since: T0,
        labelWrittenAt: T0 + MIN,
        releasedAt: null,
        labelClearedAt: null,
        run: null,
        sha: null,
        toldAt: null,
      },
    ]);
    const unwritten = ledgerOf({
      ...rows,
      state: human,
      human: { reason: "answer", since: T0 },
      labelWrittenAt: T0 - MIN,
    });
    assert.equal(unwritten.waits[0].labelWrittenAt, null);
    const self = ledgerOf({ ...rows, state: human, human: { reason: null, since: T0 } });
    assert.deepEqual(self.waits[0], {
      reason: "human",
      since: T0,
      labelWrittenAt: T0,
      releasedAt: null,
      labelClearedAt: null,
      run: null,
      sha: null,
      toldAt: null,
    });
  });

  it("PR を作って終えた回に、その回に結んだ PR の版の PR を結ぶ（無ければ、いちばん新しい PR）", () => {
    const claims = [
      {
        run: 1,
        job: "implement" as const,
        claimedAt: T0,
        outcome: "pr-created" as const,
        doneAt: T0 + MIN,
      },
      {
        run: 2,
        job: "implement" as const,
        claimedAt: T0 + HOUR,
        outcome: "pr-created" as const,
        doneAt: T0 + HOUR,
      },
    ];
    const l = ledgerOf({
      ...rows,
      state: state({ turn: "outside", run: 2 }),
      claims,
      heads: [
        { pr: 20, sha: "a1", firstSeenAt: T0, run: 1 },
        { pr: 21, sha: "b1", firstSeenAt: T0 + HOUR, run: null },
      ],
    });
    assert.deepEqual(
      l.runs.filter((r) => r.job === "implement").map((r) => [r.run, r.madePr]),
      [
        [1, 20],
        [2, 21],
      ],
    );
    assert.deepEqual(l.heads, [
      { pr: 20, sha: "a1", firstSeenAt: T0 },
      { pr: 21, sha: "b1", firstSeenAt: T0 + HOUR },
    ]);
  });

  it("今の決まりの状態を、状態の名前に直す", () => {
    assert.equal(phaseOfState(null, false), "human-driven");
    assert.equal(phaseOfState(state({ turn: "human" }), false), "human-driven");
    assert.equal(phaseOfState(state({ turn: "human" }), true), "human-wait");
    assert.equal(phaseOfState(state({ turn: "waiting", work: "refine" }), false), "refine-wait");
    assert.equal(phaseOfState(state({ turn: "waiting", work: "fix" }), false), "fix-wait");
    assert.equal(phaseOfState(state({ turn: "ai", work: "implement" }), false), "implementing");
    assert.equal(phaseOfState(state({ turn: "outside" }), false), "review-wait");
    assert.equal(phaseOfState(state({ turn: "outside", passed: true }), false), "approve-wait");
    assert.equal(phaseOfState(state({ turn: "done" }), false), "done");
  });

  it("毎時の見回りは、上限を超えたら時間帯ごとに先頭をずらし、全部を順に見直す", () => {
    const issues = Array.from({ length: 120 }, (_, i) => 120 - i);
    assert.deepEqual(shadowBatch([3, 1, 2, 2], 0, 50), [1, 2, 3]);
    const seen = new Set<number>();
    for (let hour = 0; hour < 3; hour++) {
      const batch = shadowBatch(issues, 1000 + hour, 50);
      assert.equal(batch.length, 50);
      batch.forEach((n) => seen.add(n));
    }
    assert.equal(seen.size, 120);
  });
});
