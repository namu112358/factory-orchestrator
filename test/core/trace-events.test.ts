/** 管理画面の「PR のトレース」で、人と進めたセッションの出来事を PR に分けるところ（src/console/core/trace-agents.ts の eventsOfPull） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type EventRow, eventsOfPull } from "../../src/console/core/trace-agents.ts";

const REPOSITORY = "o/r";

const event = (id: string, over: Partial<EventRow>): EventRow => ({
  id,
  session_id: "s",
  name: "claude_code.tool_result",
  at: 5,
  duration_ms: 1,
  tool_name: "Bash",
  success: 1,
  model: null,
  cost_usd: null,
  agent_id: null,
  parent_agent_id: null,
  of_subagent: 0,
  basis: null,
  ...over,
});
const made = (at: number, pr: number, session = "s", repository = REPOSITORY) => ({
  session_id: session,
  at,
  repository,
  pr,
});
const idsOf = (events: EventRow[], rows: Partial<Parameters<typeof eventsOfPull>[1]>, pr = 1) =>
  eventsOfPull(events, { works: [], pulls: [], ...rows }, { repository: REPOSITORY, pr }).map(
    ({ id }) => id,
  );

describe("人と進めたセッションの出来事を PR に分ける", () => {
  it("API の呼び出しは、時刻ではほかの PR の分でも、そのまま残す", () => {
    const events = [
      event("call", { name: "claude_code.api_request", at: 15 }),
      event("tool", { at: 15 }),
    ];
    assert.deepEqual(idsOf(events, { pulls: [made(10, 1), made(20, 2)] }), ["call"]);
  });

  it("道具とサブエージェントの終わりは、時刻で決まる PR の分だけを残す", () => {
    const events = [
      event("tool-1", { at: 5 }),
      event("agent-1", { at: 10, name: "claude_code.subagent_completed" }),
      event("tool-2", { at: 11 }),
      event("agent-2", { at: 20, name: "claude_code.subagent_completed" }),
    ];
    const pulls = [made(10, 1), made(20, 2)];
    assert.deepEqual(idsOf(events, { pulls }), ["tool-1", "agent-1"]);
    assert.deepEqual(idsOf(events, { pulls }, 2), ["tool-2", "agent-2"]);
  });

  it("作業が名指しした PR を、セッションが作った PR より先に見る", () => {
    const works = [{ session_id: "s", at: 0, repository: REPOSITORY, pr: 1 }];
    assert.deepEqual(idsOf([event("tool", {})], { works, pulls: [made(10, 2)] }), ["tool"]);
  });

  it("ほかのセッションの作業と PR では分けない", () => {
    const events = [event("mine", {}), event("other", { session_id: "t" })];
    const works = [{ session_id: "t", at: 0, repository: REPOSITORY, pr: 2 }];
    assert.deepEqual(idsOf(events, { works, pulls: [made(10, 1), made(10, 2, "t")] }), ["mine"]);
  });

  it("リポジトリの大文字と小文字は区別せず、番号が同じほかのリポジトリの PR は入れない", () => {
    const events = [event("same", {}), event("other", { session_id: "t" })];
    const pulls = [made(10, 1, "s", "O/R"), made(10, 1, "t", "o/other")];
    assert.deepEqual(idsOf(events, { pulls }), ["same"]);
  });

  it("作業も PR も無いセッションの道具は、どの PR にも入れない", () => {
    assert.deepEqual(idsOf([event("tool", {})], {}), []);
  });
});
