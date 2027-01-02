/** 離れていた人が戻った後、たまった PR を入れる順。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { mergeOrder, type OrderedPull, waitsTurn } from "../../src/director/core/merge-order.ts";

const pull = (pr: number, files: string[], below: number | null = null): OrderedPull => ({
  pr,
  files,
  below,
});

describe("入れる順", () => {
  it("重ならない PR と、重なりでつながる組を分け、どちらも小さい順、同じなら番号の順に並べる", () => {
    const pulls = [
      pull(1, ["src/a.ts", "src/b.ts", "src/x.ts"]),
      pull(2, ["src/b.ts", "src/c.ts"]),
      pull(3, ["src/c.ts"]),
      pull(4, ["src/d.ts", "src/e.ts"]),
      pull(5, ["src/f.ts"]),
      pull(7, ["src/g.ts"]),
      pull(6, ["src/g.ts"]),
    ];
    const expected = {
      apart: [5, 4],
      groups: [
        [3, 2, 1],
        [6, 7],
      ],
    };
    assert.deepEqual(mergeOrder(pulls), expected);
    assert.deepEqual(mergeOrder(pulls.toReversed()), expected, "渡す順によらない");
    assert.deepEqual(mergeOrder([]), { apart: [], groups: [] });
  });

  it("軽い場所だけの重なりは、組にしない", () => {
    const both = ["docs/design/director.md", "docs/layout.md"];
    const order = mergeOrder([pull(1, ["src/a.ts", ...both]), pull(2, ["src/b.ts", ...both])]);
    assert.deepEqual(order, { apart: [1, 2], groups: [] });
  });

  it("積んだ PR は、小さくても、ファイルが重ならなくても、下の PR のすぐ後に並べる", () => {
    const order = mergeOrder([
      pull(1, ["src/a.ts", "src/b.ts"]),
      pull(2, ["src/c.ts"], 1),
      pull(3, ["src/d.ts", "src/e.ts"], 2),
      pull(4, ["src/a.ts", "src/f.ts", "src/g.ts"]),
      pull(5, ["src/h.ts"], 99),
    ]);
    assert.deepEqual(order, { apart: [5], groups: [[1, 2, 3, 4]] });
  });

  it("前提が輪になっていたら、大きさと番号の順にし、輪に積んだ PR はその後に残す", () => {
    const order = mergeOrder([
      pull(1, ["src/a.ts", "src/b.ts"], 2),
      pull(2, ["src/a.ts"], 1),
      pull(3, ["src/c.ts"], 1),
    ]);
    assert.deepEqual(order.groups, [[2, 1, 3]]);
  });
});

describe("次に入れる 1 本", () => {
  const order = { apart: [9], groups: [[1, 2, 3]] };
  const waiting = (fixing: number[] = []) =>
    [1, 2, 3, 9].filter((pr) => waitsTurn(order, new Set(fixing), pr));

  it("組の先頭のほかは待つ。組に入らない PR は待たない", () => {
    assert.deepEqual(waiting(), [2, 3]);
  });

  it("衝突の直しが動いている PR があれば、それを先頭のままにする", () => {
    assert.deepEqual(waiting([3]), [1, 2]);
  });
});
