import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type ReviewRow,
  selfReviewAnswer,
  selfReviewLimit,
} from "../../src/dispatch/core/self-review.ts";

const BOTH = { first: true, again: true };
const NEITHER = { first: false, again: false };

/** at は、渡した順の番号（1 から） */
type Step = [name: ReviewRow["name"], head: string, verdict: ReviewRow["verdict"], clone: string];
const self = (head: string, clone = "c1"): Step => ["self-review", head, "pass", clone];
const reviewer = (head: string, verdict: ReviewRow["verdict"], clone = "c1"): Step => [
  "prereview",
  head,
  verdict,
  clone,
];

/** 同じ流れの PR を count 本 */
const pulls = (count: number, steps: readonly Step[]): ReviewRow[] =>
  Array.from({ length: count }, (_, pr) =>
    steps.map(([name, head, verdict, clone], at) => {
      return { pr, clone, name, verdict, head, at: at + 1, copies: 1 };
    }),
  ).flat();

const answer = (rows: readonly ReviewRow[]) => selfReviewAnswer(380, rows);

it("設定は 0 以上の整数の文字列だけを読み、380 を超えたら 380、ほかは 0 にする", () => {
  for (const value of [undefined, "", "0", "-1", "1.5", "1e2", " 10", "10 ", "１０", "on"])
    assert.equal(selfReviewLimit(value), 0, JSON.stringify(value));
  assert.equal(selfReviewLimit("1"), 1);
  assert.equal(selfReviewLimit("380"), 380);
  assert.equal(selfReviewLimit("381"), 380);
  assert.equal(selfReviewLimit("9".repeat(400)), 380);
});

describe("回数の上限", () => {
  it("組にならない回も数え、設定の値に達したら、どちらの側もしない", () => {
    const rows = pulls(3, [self("a")]);
    assert.deepEqual(selfReviewAnswer(4, rows), BOTH);
    assert.deepEqual(selfReviewAnswer(3, rows), NEITHER);
    assert.deepEqual(selfReviewAnswer(2, rows), NEITHER, "たまった後に、設定を下げた");
    assert.deepEqual(selfReviewAnswer(0, []), NEITHER);
  });

  it("レビュー役の回は数えず、PR の作り直しで重なった行は重ねて数える", () => {
    const [own, other] = pulls(1, [self("a"), reviewer("a", "pass")]);
    assert.ok(own && other);
    const rows = [
      { ...own, copies: 2 },
      { ...other, copies: 2 },
    ];
    assert.deepEqual(selfReviewAnswer(3, rows), BOTH);
    assert.deepEqual(selfReviewAnswer(2, rows), NEITHER);
  });
});

describe("組になった差し戻しが 30 件たまった側", () => {
  const first = [self("a"), reviewer("a", "stop")];
  const again = [reviewer("a", "pass"), self("b"), reviewer("b", "stop")];

  it("最初の 1 回の側だけをやめる", () => {
    assert.deepEqual(answer(pulls(29, first)), BOTH);
    for (const count of [30, 31])
      assert.deepEqual(answer(pulls(count, first)), { first: false, again: true });
  });

  it("見せ直しの側だけをやめる", () => {
    assert.deepEqual(answer(pulls(29, again)), BOTH);
    for (const count of [30, 31])
      assert.deepEqual(answer(pulls(count, again)), { first: true, again: false });
  });

  it("直前のレビュー役は、別の clone の、組になっていない行も見る", () => {
    const steps = [reviewer("a", "pass", "c2"), self("b"), reviewer("b", "stop")];
    assert.deepEqual(answer(pulls(30, steps)), { first: true, again: false });
  });

  const uncounted: [string, Step[]][] = [
    ["レビュー役の合格", [self("a"), reviewer("a", "pass")]],
    ["差し戻しの後の見せ直し", [reviewer("a", "stop"), self("b"), reviewer("b", "stop")]],
    ["レビュー役より後の自己レビュー", [reviewer("a", "stop"), self("a")]],
    ["違う commit", [self("a"), reviewer("b", "stop")]],
    ["違う clone", [self("a", "c2"), reviewer("a", "stop")]],
    [
      "同じ commit の 2 回めのレビュー役",
      [reviewer("a", "pass"), self("a"), reviewer("a", "stop")],
    ],
  ];
  for (const [name, steps] of uncounted)
    it(`${name}は、数えない`, () => assert.deepEqual(answer(pulls(30, steps)), BOTH));

  it("違う PR の記録と、同じ時刻の記録は、組にしない", () => {
    const rows = pulls(30, first);
    const apart = rows.map((row) =>
      row.name === "prereview" ? { ...row, pr: row.pr + 100 } : row,
    );
    assert.deepEqual(answer(apart), BOTH);
    assert.deepEqual(answer(rows.map((row) => ({ ...row, at: 1 }))), BOTH);
  });
});
