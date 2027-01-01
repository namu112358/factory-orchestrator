/**
 * 目的（Epic）の分け方（src/console/core/goals.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { goalOf } from "../../src/console/core/goals.ts";

type Child = Parameters<typeof goalOf>[1][number];
type Standing = Child["standing"];

const childOf = (
  issue: number,
  place: Standing["place"],
  { hold = null, ...over }: Partial<Child["issue"]> & Partial<Standing> = {},
): Child => ({
  issue: { issue, blockers: { count: 0, issues: [] }, linkedHold: null, ...over },
  standing: { place, hold },
});
const blockedBy = (issue: number, count: number, issues: number[] | null): Child =>
  childOf(issue, "waiting", { hold: "blocked", blockers: { count, issues } });
const held = (issue: number, hold: Standing["hold"]): Child => childOf(issue, "waiting", { hold });
const person = childOf(5, "person");
const manual = childOf(6, "manual");
const running = childOf(7, "running");

const goal = (children: Child[], closed: number[] = []) =>
  goalOf({ total: 9, completed: 2 }, children, new Set(closed));
const waits = (children: Child[], closed?: number[]) => {
  const { stage, waits: found } = goal(children, closed);
  assert.equal(stage, "stuck");
  return found.map(({ on, numbers }) => [on, numbers]);
};
const CLEAR = { stage: "clear", waits: [] };

describe("中の Issue が全部終わり", () => {
  it("終わった数が全体の数に届いていれば、開いて見える子がいても終わりに入れる", () => {
    const all = goalOf({ total: 2, completed: 2 }, [person], new Set());
    assert.deepEqual(all, { stage: "done", waits: [] });
  });
});

describe("詰まりのない目的", () => {
  it("動いている子が 1 つでもあれば、人の番や前提待ちの子がいても入れる", () => {
    assert.deepEqual(goal([person, blockedBy(1, 1, [3]), manual, running]), CLEAR);
  });

  it("放っておいても進む待ちだけか、開いている子が見えなければ入れる", () => {
    for (const hold of ["order", "overlap", "unknown"] as const) {
      assert.deepEqual(goal([held(1, hold)]), CLEAR, hold);
      assert.deepEqual(goal([held(1, hold), manual]), CLEAR, hold);
    }
    assert.deepEqual(goal([]), CLEAR);
  });

  it("控えの後に前提が全部閉じた子は、待っていないと読む", () => {
    assert.deepEqual(goal([blockedBy(1, 2, [3, 4])], [3, 4]), CLEAR);
  });
});

describe("止まっている目的", () => {
  it("人の番の子は、番号の順に並べる", () => {
    assert.deepEqual(waits([childOf(12, "person"), person, manual]), [["person", [5, 12]]]);
  });

  it("前提待ちは、開いている前提の番号を、重ねずに出す", () => {
    const children = [blockedBy(1, 2, [4, 3]), blockedBy(2, 1, [3])];
    assert.deepEqual(waits(children), [["blocked", [3, 4]]]);
    assert.deepEqual(waits(children, [3]), [["blocked", [4]]]);
  });

  it("順に待つ子どうしの番号は省き、元の前提だけを出す。輪になっていれば、全部を出す", () => {
    const chain = [blockedBy(1, 1, [30]), blockedBy(2, 1, [1]), blockedBy(3, 1, [2])];
    assert.deepEqual(waits(chain), [["blocked", [30]]]);
    assert.deepEqual(waits([blockedBy(1, 2, [6, 30]), manual]), [["blocked", [6, 30]]]);
    assert.deepEqual(waits([blockedBy(1, 1, [2]), blockedBy(2, 1, [1])]), [["blocked", [1, 2]]]);
  });

  it("前提の番号が分からなくても止まっていると読み、分かる分と分けて出す", () => {
    const old = childOf(8, "waiting", { hold: "blocked", blockers: null });
    assert.deepEqual(waits([blockedBy(1, 1, null), old]), [["unknown", [1, 8]]]);
    assert.deepEqual(waits([blockedBy(1, 2, [3])]), [
      ["blocked", [3]],
      ["unknown", [1]],
    ]);
  });

  it("元の前提の番号が分からなければ、順に待つ子どうしの番号を省き、分からない前提だけを出す", () => {
    const chain = [blockedBy(1, 1, null), blockedBy(2, 1, [1]), blockedBy(3, 1, [2])];
    assert.deepEqual(waits(chain), [["unknown", [1]]]);
    assert.deepEqual(waits([...chain, blockedBy(4, 1, [30])]), [
      ["blocked", [30]],
      ["unknown", [1]],
    ]);
  });

  it("輪になった子の番号は、関わりの無い元の前提や、番号の分からない前提があっても省かない", () => {
    const loop = [blockedBy(10, 1, [11]), blockedBy(11, 1, [10])];
    assert.deepEqual(waits([...loop, blockedBy(1, 1, null)]), [
      ["blocked", [10, 11]],
      ["unknown", [1]],
    ]);
    assert.deepEqual(waits([...loop, blockedBy(1, 1, [30])]), [["blocked", [10, 11, 30]]]);
    const way = [blockedBy(10, 2, [11, 30]), blockedBy(11, 1, [10])];
    assert.deepEqual(waits(way), [["blocked", [30]]]);
    assert.deepEqual(waits(way, [30]), [["blocked", [10, 11]]]);
  });

  it("人の PR と、止めたリポジトリも、待っているものに入れる。人の番を先に出す", () => {
    const pull = childOf(1, "waiting", { hold: "person-pull", linkedHold: 30 });
    assert.deepEqual(waits([held(2, "stopped"), pull, person]), [
      ["person", [5]],
      ["person-pull", [30]],
      ["stopped", [2]],
    ]);
  });

  it("開いている子がどれも自動に回っていなければ、始める合図を待っていると読む", () => {
    assert.deepEqual(waits([manual, childOf(4, "manual")]), [["start", [4, 6]]]);
  });
});
