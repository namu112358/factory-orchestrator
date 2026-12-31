/**
 * 管理画面の「PR のトレース」で、サブエージェントをレビューの記録・agent_id の無い費用と、時刻で結ぶところ
 * （src/console/core/trace-subagents.ts と、trace-agents.ts の使い方）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  attendedRun,
  type EventRow,
  reviewsOf,
  runSpans,
  totalCost,
} from "../../src/console/core/trace-agents.ts";
import type { ReviewRow } from "../../src/console/core/trace-subagents.ts";
import type { AgentSpan } from "../../src/console/core/trace.ts";

const row = (id: string, over: Partial<EventRow>): EventRow => ({
  id,
  session_id: "s",
  name: "claude_code.api_request",
  at: 0,
  duration_ms: 0,
  tool_name: null,
  success: null,
  model: "m",
  cost_usd: null,
  agent_id: null,
  parent_agent_id: null,
  of_subagent: 1,
  basis: null,
  ...over,
});
/** from〜to に動いたサブエージェントの終わり */
const ended = (id: string, [from, to]: [number, number], over: Partial<EventRow> = {}) =>
  row(id, {
    name: "claude_code.subagent_completed",
    at: to,
    duration_ms: to - from,
    model: null,
    ...over,
  });
/** agent_id の値の無い、古い呼び出し */
const call = (id: string, at: number, usd: number | null) => row(id, { at, cost_usd: usd });

const agentsOf = (events: EventRow[], reviews: ReviewRow[] = []): AgentSpan[] =>
  runSpans([attendedRun("s")], events, reviewsOf(events, reviews)).filter(
    (span): span is AgentSpan => span.kind === "agent",
  );
const short = ({ id }: AgentSpan) => id.replace(/^agent:s:/u, "");
const rolesOf = (events: EventRow[], reviews: ReviewRow[]) =>
  Object.fromEntries(agentsOf(events, reviews).map((a) => [short(a), [a.role, a.result]]));
const costsOf = (events: EventRow[]) =>
  Object.fromEntries(agentsOf(events).map((a) => [short(a), [a.cost_usd, a.cost_estimate]]));
const stop = (at: number): ReviewRow => ({ verdict: "stop", at });
const pass = (at: number): ReviewRow => ({ verdict: "pass", at });

const MAIN = { main: ["main", null] };

describe("レビュー役", () => {
  const a = ended("e1", [0, 10_000], { agent_id: "a" });
  const b = ended("e2", [0, 12_000], { agent_id: "b" });

  it("終わりが記録と 4 秒未満で合うものだけをレビューにし、合否を結果にする", () => {
    assert.deepEqual(rolesOf([a], [stop(13_999)]), {
      ...MAIN,
      "subagent:a": ["review", "rejected"],
    });
    assert.deepEqual(rolesOf([a], [pass(6001)]), {
      ...MAIN,
      "subagent:a": ["review", "success"],
    });
    assert.deepEqual(rolesOf([a], [stop(14_000)]), {
      ...MAIN,
      "subagent:a": ["unknown", null],
    });
  });

  it("1 つの記録に 2 つ合えば、どちらも分からないにする。片方がほかの記録と合っていても同じ", () => {
    const unknown = { ...MAIN, "subagent:a": ["unknown", null], "subagent:b": ["unknown", null] };
    assert.deepEqual(rolesOf([a, b], [stop(11_000)]), unknown);
    assert.deepEqual(rolesOf([a, b], [stop(11_000), stop(15_500)]), unknown);
  });

  it("別のセッションで同じ頃に終わったものも、合う相手に数える", () => {
    const other = ended("e3", [0, 10_500], { agent_id: "c", session_id: "t" });
    const reviews = reviewsOf([a, other], [stop(10_000)]);
    assert.equal(reviews.size, 0);
  });

  it("同じサブエージェントが 2 度終わっていても、1 つと数え、突き返しを残す", () => {
    const again = ended("e4", [10_500, 11_000], { agent_id: "a" });
    assert.deepEqual(rolesOf([a, again], [stop(10_000), pass(11_000)]), {
      ...MAIN,
      "subagent:a": ["review", "rejected"],
    });
  });

  it("agent_id の無い終わりも、1 つずつ別のサブエージェントとして見分ける", () => {
    const events = [ended("old1", [0, 10_000]), ended("old2", [0, 30_000])];
    assert.deepEqual(rolesOf(events, [stop(10_000)]), {
      ...MAIN,
      "subagent:ended:old1": ["review", "rejected"],
      "subagent:ended:old2": ["unknown", null],
    });
  });
});

describe("agent_id の無い費用", () => {
  const first = ended("x", [10_000, 20_000]);
  const second = ended("y", [15_000, 30_000]);

  it("動いていた時刻で結び、同時に動いた分は等分し、合わない分は分からないものに残す", () => {
    const events = [
      first,
      second,
      call("c1", 8500, 1),
      call("c2", 18_000, 4),
      call("c3", 31_500, 8),
      call("c4", 31_501, 16),
      row("c5", { of_subagent: 0, at: 18_000, cost_usd: 32 }),
    ];
    assert.deepEqual(costsOf(events), {
      main: [32, null],
      "subagent:ended:x": [3, "time-shared"],
      "subagent:ended:y": [10, "time-shared"],
      unknown: [16, null],
    });
    const spans = runSpans([attendedRun("s")], events);
    assert.equal(totalCost(spans), 61);
    // 呼び出しは、等分したものをどちらの下にも置けないので、動かさない
    const calls = spans.filter((span) => span.kind === "ai_call");
    assert.equal(calls.filter((span) => span.parent_id === "agent:s:unknown").length, 4);
  });

  it("終わりと費用が同じ呼び出しが 2 つあっても、1 つにまとめない", () => {
    const events = [first, call("c1", 12_000, 2), call("c2", 12_000, 2)];
    assert.deepEqual(costsOf(events)["subagent:ended:x"], [4, "time"]);
    assert.equal(totalCost(agentsOf(events)), 4);
  });

  it("agent_id のある呼び出しは、時刻で移さず、推定の印も付けない", () => {
    const events = [first, row("c1", { agent_id: "a", at: 12_000, cost_usd: 2 })];
    assert.deepEqual(costsOf(events), {
      main: [0, null],
      "subagent:ended:x": [null, null],
      "subagent:a": [2, null],
    });
  });

  it("費用の値が無い呼び出しは動かさず、合計も 0 にしない", () => {
    const events = [first, call("c1", 12_000, null)];
    assert.deepEqual(costsOf(events), {
      main: [0, null],
      "subagent:ended:x": [null, null],
      unknown: [null, null],
    });
    assert.equal(totalCost(agentsOf(events)), null);
  });
});
