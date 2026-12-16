import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { admit, openSlots, selectToStart, startWork } from "../../src/core/gate.ts";
import { DEFAULT_LIMITS } from "../../src/core/ports.ts";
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
  it("人ごとの上限の既定は 3", () => {
    assert.equal(WIP_LIMIT, 3);
    assert.deepEqual(DEFAULT_LIMITS, { perOwner: 3, total: null });
  });

  it("作業中（AI の番と、レビュー待ちの外の番）を数え、上限より少ない分だけ空きがある", () => {
    assert.equal(openSlots([]), 3);
    assert.equal(openSlots([at(1, "ai"), at(2, "outside")]), 1);
    assert.equal(openSlots([at(1, "ai"), at(2, "outside"), at(3, "ai")]), 0);
    assert.equal(openSlots([at(1, "ai"), at(2, "ai"), at(3, "ai"), at(4, "outside")]), 0);
  });

  it("Approve 待ち（外の番で passed）・人の番・待ちの番・終わりの番は、何件あっても枠を使わない", () => {
    const approval = Array.from({ length: 10 }, (_, i) => at(100 + i, "outside", { passed: true }));
    assert.equal(openSlots([...approval, at(1, "human"), waiting(2, T), at(3, "done")]), 3);
    assert.deepEqual(selectToStart([...approval, waiting(2, T)]), [2]);
    // レビュー待ちは数える
    const review = Array.from({ length: 3 }, (_, i) => at(200 + i, "outside"));
    assert.deepEqual(selectToStart([...review, waiting(2, T)]), []);
  });

  it("待っている Issue を、番号ではなく待ち始めた順に、空きの数だけ選ぶ", () => {
    const states = [
      at(1, "ai"),
      at(2, "ai"),
      waiting(30, T + 2 * MIN),
      waiting(10, T + 5 * MIN),
      waiting(20, T),
    ];
    assert.deepEqual(selectToStart(states), [20]);
  });

  it("待ち始めが同じなら、番号の小さい順", () => {
    assert.deepEqual(selectToStart([waiting(9, T), waiting(4, T)]), [4, 9]);
  });

  it("空きが無ければ選ばない", () => {
    const full = [at(1, "ai"), at(2, "ai"), at(3, "ai"), waiting(4, T)];
    assert.deepEqual(selectToStart(full), []);
    assert.deepEqual(admit(full, T), { states: full, actions: [] });
  });

  it("選んだ Issue を AI の番にし、回の番号を上げ、着手までの期限を付け、Routine の起動を頼む", () => {
    const states = [at(1, "ai"), at(2, "ai"), waiting(5, T + MIN), waiting(4, T)];
    const r = admit(states, T + 10 * MIN);
    assert.deepEqual(
      r.states.map((s) => [s.issue, s.turn]),
      [
        [1, "ai"],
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

describe("人ごとの枠（Issue #125）", () => {
  const owners = (entries: [number, string | null][]) => new Map(entries);

  it("2 人がそれぞれ 4 件ずつ待つと、1 人 3 件ずつ選び、残りは待つ", () => {
    const states = [
      ...[1, 2, 3, 4].map((n) => waiting(n, T + n * MIN)),
      ...[11, 12, 13, 14].map((n) => waiting(n, T + n * MIN)),
    ];
    const who = owners([
      ...[1, 2, 3, 4].map((n): [number, string] => [n, "dev-a"]),
      ...[11, 12, 13, 14].map((n): [number, string] => [n, "dev-b"]),
    ]);
    assert.deepEqual(selectToStart(states, who), [1, 2, 3, 11, 12, 13]);
    const first = admit(states, T + 20 * MIN, who);
    assert.equal(first.actions.length, 6);
    assert.deepEqual(admit(first.states, T + 21 * MIN, who).actions, []);
  });

  it("1 人の枠が埋まっても、もう 1 人の Issue は通す（先に待っていても、枠の埋まった人の Issue は飛ばす）", () => {
    const states = [
      at(1, "ai"),
      at(2, "outside"),
      at(3, "ai"),
      waiting(4, T),
      waiting(11, T + MIN),
    ];
    const who = owners([
      [1, "dev-a"],
      [2, "dev-a"],
      [3, "dev-a"],
      [4, "dev-a"],
      [11, "dev-b"],
    ]);
    assert.deepEqual(selectToStart(states, who), [11]);
    assert.equal(openSlots(states, "dev-a", who), 0);
    assert.equal(openSlots(states, "dev-b", who), 3);
  });

  it("ログイン名の大文字と小文字は区別しない。持ち主の分からない Issue は、まとめて 1 人として数える", () => {
    const states = [
      at(1, "ai"),
      at(2, "ai"),
      waiting(3, T),
      waiting(4, T + MIN),
      waiting(5, T + 2 * MIN),
    ];
    const who = owners([
      [1, "Dev-A"],
      [2, "dev-a"],
      [3, "DEV-A"],
      [4, "dev-a"],
      [5, null],
    ]);
    assert.deepEqual(selectToStart(states, who), [3, 5]);
    assert.deepEqual(
      selectToStart([waiting(6, T), waiting(7, T), waiting(8, T), waiting(9, T)]),
      [6, 7, 8],
    );
  });

  it("全体の上限を置くと、人ごとの空きがあっても、全体でそれ以上は選ばない", () => {
    const states = [at(1, "ai"), waiting(2, T), waiting(11, T + MIN), waiting(12, T + 2 * MIN)];
    const who = owners([
      [1, "dev-a"],
      [2, "dev-a"],
      [11, "dev-b"],
      [12, "dev-b"],
    ]);
    const limits = { perOwner: 3, total: 3 };
    assert.deepEqual(selectToStart(states, who, limits), [2, 11]);
    assert.equal(openSlots(states, "dev-b", who, limits), 2);
    // 人ごとの上限を替える
    assert.deepEqual(selectToStart(states, who, { perOwner: 1, total: null }), [11]);
  });
});

describe("リファインメントと実装の枠を分ける（Issue #204）", () => {
  const split = { perOwner: 3, total: null, refinePerOwner: 3 };
  const refining = (issue: number) => at(issue, "ai", { work: "refine" });
  const refineWait = (issue: number, since: number) =>
    at(issue, "waiting", { waitingSince: since, work: "refine" });
  const who = (issues: number[]) => new Map(issues.map((n): [number, string] => [n, "dev-a"]));

  it("同じ人の実装の枠が 3 本埋まっていても（レビュー待ちの PR を含む）、リファインメントの待ちは起動する", () => {
    const states = [
      at(1, "ai"),
      at(2, "outside"),
      at(3, "ai", { work: "fix" }),
      waiting(4, T),
      refineWait(5, T + MIN),
    ];
    const owners = who([1, 2, 3, 4, 5]);
    assert.deepEqual(selectToStart(states, owners, split), [5]);
    assert.equal(openSlots(states, "dev-a", owners, split, "implement"), 0);
    assert.equal(openSlots(states, "dev-a", owners, split, "refine"), 3);
    // 分けない（前の決まりの既定）なら、今までどおり 1 つの枠で止まる
    assert.deepEqual(selectToStart(states, owners), []);
  });

  it("リファインメントが 3 本動いているとき、4 本めのリファインメントは待ち、実装の待ちは起動する", () => {
    const states = [refining(1), refining(2), refining(3), refineWait(4, T), waiting(5, T + MIN)];
    const owners = who([1, 2, 3, 4, 5]);
    assert.deepEqual(selectToStart(states, owners, split), [5]);
  });

  it("待ちの順は種類の中で保つ", () => {
    const states = [
      refineWait(10, T + 3 * MIN),
      waiting(20, T + 2 * MIN),
      refineWait(11, T + MIN),
      refineWait(12, T + 4 * MIN),
      refineWait(13, T),
      refineWait(14, T + 5 * MIN),
    ];
    const owners = who([10, 11, 12, 13, 14, 20]);
    assert.deepEqual(selectToStart(states, owners, split), [13, 11, 20, 10]);
  });

  it("全体の上限は、2 つの種類を合わせて数える", () => {
    const states = [at(1, "ai"), refining(2), refineWait(3, T), waiting(4, T + MIN)];
    const owners = who([1, 2, 3, 4]);
    assert.deepEqual(selectToStart(states, owners, { ...split, total: 3 }), [3]);
    assert.equal(openSlots(states, "dev-a", owners, { ...split, total: 3 }, "refine"), 1);
    assert.deepEqual(selectToStart(states, owners, { ...split, total: 2 }), []);
  });

  it("admit は、同じ Issue に起動を 2 度出さない", () => {
    const states = [at(1, "ai"), at(2, "ai"), at(3, "ai"), refineWait(4, T)];
    const owners = who([1, 2, 3, 4]);
    const first = admit(states, T + MIN, owners, split);
    assert.equal(first.actions.length, 1);
    assert.deepEqual(admit(first.states, T + 2 * MIN, owners, split).actions, []);
  });
});
