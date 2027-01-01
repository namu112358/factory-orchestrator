/**
 * 管理画面の「PR のトレース」の、回とエージェントのスパン（src/console/core/trace-agents.ts・trace-share.ts）と、上限
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  attendedRun,
  type ClaimRow,
  claimedRuns,
  type EventRow,
  runSpans,
  totalCost,
} from "../../src/console/core/trace-agents.ts";
import { pullAt } from "../../src/console/core/trace-share.ts";
import { capped, type TraceSpan } from "../../src/console/core/trace.ts";

let seq = 0;
const event = (over: Partial<EventRow>): EventRow => ({
  id: `e-${++seq}`,
  session_id: "s",
  name: "claude_code.api_request",
  at: 100,
  duration_ms: 10,
  tool_name: null,
  success: null,
  model: "m",
  cost_usd: 1,
  agent_id: null,
  parent_agent_id: null,
  of_subagent: 0,
  basis: null,
  ...over,
});
const claim = (over: Partial<ClaimRow>): ClaimRow => ({
  run: 1,
  job: "implement",
  session_id: "s",
  claimed_at: 50,
  ended_at: 200,
  end_kind: "done",
  outcome: "pr-created",
  ...over,
});

const attended = (events: EventRow[]) => runSpans([attendedRun("s")], events);
const agents = (spans: TraceSpan[]) => spans.filter((span) => span.kind === "agent");
const costs = (spans: TraceSpan[]) => agents(spans).map((a) => [a.id, a.parent_id, a.cost_usd]);

describe("エージェントの入れ子", () => {
  it("親に名指しされただけのエージェントも、費用 0 で足して、入れ子を保つ", () => {
    const spans = attended([event({ agent_id: "b", parent_agent_id: "a", of_subagent: 1 })]);
    assert.deepEqual(costs(spans), [
      ["agent:s:subagent:b", "agent:s:subagent:a", 1],
      ["agent:s:main", "run:s", 0],
      ["agent:s:subagent:a", "agent:s:main", 0],
    ]);
  });

  it("自分を親と名乗る記録は、本体の下に置く", () => {
    const spans = attended([event({ agent_id: "a", parent_agent_id: "a", of_subagent: 1 })]);
    assert.equal(agents(spans)[0]?.parent_id, "agent:s:main");
  });

  it("agent_id の値が無いサブエージェントの分は、本体に混ぜず、分からないものにまとめる", () => {
    const spans = attended([event({}), event({ of_subagent: 1, cost_usd: 5 })]);
    assert.deepEqual(costs(spans), [
      ["agent:s:main", "run:s", 1],
      ["agent:s:unknown", "agent:s:main", 5],
    ]);
  });
});

describe("費用", () => {
  it("呼び出しの記録が無ければ、合計は 0 でなく null", () => {
    assert.equal(totalCost([]), null);
    assert.equal(totalCost(attended([event({ name: "claude_code.tool_result" })])), null);
  });

  it("費用の値の無い呼び出しだけなら null、値のあるものがあれば、その合計", () => {
    assert.equal(totalCost(attended([event({ cost_usd: null })])), null);
    assert.equal(totalCost(attended([event({ cost_usd: null }), event({ cost_usd: 2 })])), 2);
  });
});

describe("PR に結んだ根拠", () => {
  const basisOf = ([run]: TraceSpan[]) => (run?.kind === "run" ? run.cost_basis : undefined);

  it("費用の値の無い根拠は、0 でなく null にする", () => {
    const spans = attended([
      event({ basis: "named", cost_usd: null }),
      event({ basis: "time-only", cost_usd: null }),
      event({ basis: "time-only", cost_usd: 2 }),
    ]);
    assert.deepEqual(basisOf(spans), [
      { basis: "named", cost_usd: null },
      { basis: "time-only", cost_usd: 2 },
    ]);
  });

  it("人と進めたセッションに呼び出しの記録が無ければ空、自動の回は null にする", () => {
    assert.deepEqual(basisOf(attended([event({ name: "claude_code.tool_result" })])), []);
    assert.equal(basisOf(runSpans(claimedRuns([claim({})]), [event({})])), null);
  });
});

describe("自動の回", () => {
  it("終わり方を結果にし、止まった・追い越された回は、結果を無しにする", () => {
    const results = [
      [{ outcome: "pr-created" }, "success"],
      [{ outcome: "fixed" }, "success"],
      [{ outcome: "refined" }, "success"],
      [{ outcome: "researched" }, "success"],
      [{ outcome: "failed" }, "failure"],
      [{ outcome: "blocked" }, null],
      [{ end_kind: "expired", outcome: null }, "failure"],
      [{ end_kind: "superseded", outcome: null }, null],
      [{ end_kind: null, outcome: null, ended_at: null }, null],
    ] as const;
    for (const [over, result] of results) {
      assert.equal(claimedRuns([claim(over)])[0]?.result, result, JSON.stringify(over));
    }
  });

  it("同じセッションが 2 度取っていても、費用を二重に数えない", () => {
    const runs = claimedRuns([claim({}), claim({ run: 2, job: "fix" })]);
    assert.deepEqual(
      runs.map((run) => run.name),
      ["implement"],
    );
    assert.equal(totalCost(runSpans(runs, [event({})])), 1);
  });

  it("前後の記録が収まるまで広げ、終わっていない回は終わりを無しにする", () => {
    const events = [event({ at: 40 }), event({ at: 250 })];
    const spanOf = (over: Partial<ClaimRow>) => runSpans(claimedRuns([claim(over)]), events)[0];
    assert.deepEqual([spanOf({})?.start, spanOf({})?.end], [30, 250]);
    assert.equal(spanOf({ ended_at: null, end_kind: null, outcome: null })?.end, null);
  });

  it("セッションを名乗らなかった回も、エージェントの無い回として残す", () => {
    const spans = runSpans(claimedRuns([claim({ session_id: null })]), []);
    assert.deepEqual(
      spans.map((span) => [span.kind, span.start, span.end]),
      [["run", 50, 200]],
    );
  });
});

describe("時刻での PR の分け方", () => {
  const made = (at: number, pr: number) => ({ session_id: "s", repository: "o/r", at, pr });
  const work = (at: number, pr: number | null = null) => ({
    session_id: "s",
    repository: "o/r",
    at,
    pr,
  });
  const prAt = (at: number, works: ReturnType<typeof work>[], pulls = [made(10, 1), made(20, 2)]) =>
    pullAt(at, works, pulls)?.pr ?? null;

  it("次に作った PR、無ければ前に作った PR に入れる", () => {
    assert.deepEqual(
      [5, 10, 11, 30].map((at) => prAt(at, [])),
      [1, 1, 2, 2],
    );
    assert.equal(prAt(5, [], []), null);
  });

  it("名指しした PR を先に見て、作業の区切りをまたがない", () => {
    assert.equal(prAt(30, [work(0), work(25, 9)]), 9);
    assert.equal(prAt(12, [work(0), work(15)]), 1);
    // 伝える前の分は、はじめの作業に入れる
    assert.equal(prAt(1, [work(3, 9)]), 9);
    // PR を作らなかった作業は、後の作業で次に作った PR に入れる
    assert.equal(prAt(12, [work(11), work(15)]), 1);
    assert.equal(prAt(13, [work(0, 9), work(12), work(15)]), 2);
  });
});

it("上限を超えたら、AI の呼び出しと道具だけを新しいほうから落とす", () => {
  const events = [1, 2, 3, 4].map((n) => event({ id: `c${n}`, at: n * 100 }));
  const all = attended(events);
  const { spans, dropped } = capped(all, 4);
  assert.equal(dropped, 2);
  assert.deepEqual(
    spans.map((span) => span.id),
    ["run:s", "agent:s:main", "ai_call:c1", "ai_call:c2"],
  );
  assert.equal(totalCost(spans), 4);
  // 残すものだけで上限を超えても、残すものは落とさない
  assert.equal(capped(all, 1).spans.length, 2);
  assert.equal(capped(all).dropped, 0);
});
