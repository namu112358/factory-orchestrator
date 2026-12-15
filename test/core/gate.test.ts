import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { admit, openSlots, selectToStart, startWork } from "../../src/core/gate.ts";
import { START_DEADLINE_MS, WIP_LIMIT } from "../../src/core/rules.ts";
import { initialState } from "../../src/core/turn.ts";
import type { IssueState, Turn } from "../../src/core/types.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;
const at = (issue: number, turn: Turn, o: Partial<IssueState> = {}): IssueState => ({
  ...initialState(issue),
  turn,
  ...o,
});
const waiting = (issue: number, since: number) => at(issue, "waiting", { waitingSince: since });

describe("関門（空きの枠）", () => {
  it("上限は 3", () => {
    assert.equal(WIP_LIMIT, 3);
  });

  it("AI の番と外の番を合わせて数え、上限より少ない分だけ空きがある", () => {
    assert.equal(openSlots([]), 3);
    assert.equal(openSlots([at(1, "ai"), at(2, "outside")]), 1);
    assert.equal(openSlots([at(1, "ai"), at(2, "outside"), at(3, "ai")]), 0);
    assert.equal(openSlots([at(1, "ai"), at(2, "ai"), at(3, "ai"), at(4, "outside")]), 0);
  });

  it("人の番・待ちの番・終わりの番は、枠を使わない", () => {
    assert.equal(openSlots([at(1, "human"), waiting(2, T), at(3, "done")]), 3);
  });

  it("待っている Issue を、番号ではなく待ち始めた順に、空きの数だけ選ぶ", () => {
    const states = [
      at(1, "ai"),
      waiting(30, T + 2 * MIN),
      waiting(10, T + 5 * MIN),
      waiting(20, T),
    ];
    assert.deepEqual(selectToStart(states), [20, 30]);
  });

  it("待ち始めが同じなら、番号の小さい順", () => {
    assert.deepEqual(selectToStart([waiting(9, T), waiting(4, T)]), [4, 9]);
  });

  it("空きが無ければ選ばない", () => {
    const full = [at(1, "ai"), at(2, "outside"), at(3, "ai"), waiting(4, T)];
    assert.deepEqual(selectToStart(full), []);
    assert.deepEqual(admit(full, T), { states: full, actions: [] });
  });

  it("選んだ Issue を AI の番にし、回の番号を上げ、着手までの期限を付け、Routine の起動を頼む", () => {
    const states = [at(1, "outside"), at(2, "ai"), waiting(5, T + MIN), waiting(4, T)];
    const r = admit(states, T + 10 * MIN);
    assert.deepEqual(
      r.states.map((s) => [s.issue, s.turn]),
      [
        [1, "outside"],
        [2, "ai"],
        [5, "waiting"],
        [4, "ai"],
      ],
    );
    const started = r.states[3];
    assert.equal(started.run, 1);
    assert.equal(started.claimed, false);
    assert.equal(started.deadline, T + 10 * MIN + START_DEADLINE_MS);
    assert.equal(started.waitingSince, null);
    assert.deepEqual(r.actions, [{ type: "fire", issue: 4, run: 1, job: "implement" }]);
  });

  it("関門を通した後にもう一度呼んでも、上限を超えて選ばない", () => {
    const states = [
      waiting(1, T),
      waiting(2, T + MIN),
      waiting(3, T + 2 * MIN),
      waiting(4, T + 3 * MIN),
    ];
    const first = admit(states, T);
    assert.equal(first.actions.length, 3);
    const second = admit(first.states, T + MIN);
    assert.deepEqual(second.actions, []);
    assert.deepEqual(second.states, first.states);
  });

  it("待ちの番でない Issue は、AI の番にしない", () => {
    const r = startWork(at(1, "human"), T);
    assert.equal(r.accepted, false);
    assert.equal(r.state.turn, "human");
  });
});
