/**
 * 前提の Issue が待たせている件数（src/console/core/blocks.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { blocksOf } from "../../src/console/core/blocks.ts";
import type { SnapshotIssue } from "../../src/flow/core/issue-snapshot.ts";

const issueOf = (issue: number, blockers: SnapshotIssue["blockers"]): SnapshotIssue => ({
  issue,
  title: `題 ${issue}`,
  people: [],
  labels: [],
  phase: null,
  wait: null,
  since: null,
  blockedBy: 0,
  overlapWith: [],
  linkedHold: null,
  autoSkip: null,
  retry: null,
  parent: null,
  children: null,
  blockers,
});
const on = (issue: number, ...issues: number[]) => issueOf(issue, { count: issues.length, issues });
const waits = (open: SnapshotIssue[], closed: number[] = []) =>
  blocksOf(open, new Set(closed)).blocks.map(({ issue, waiting }) => [issue, waiting]);

describe("詰まり", () => {
  it("間接に待っているものも数え、いくつもの道で待っていても 1 度だけにする", () => {
    // 4 は 2 と 3 の両方を通って 1 を待つ
    const open = [on(1), on(2, 1), on(3, 1), on(4, 2, 3)];
    assert.deepEqual(waits(open), [
      [1, [2, 3, 4]],
      [2, [4]],
      [3, [4]],
    ]);
  });

  it("件数の多い順、同じなら番号の小さい順に並べる", () => {
    const open = [on(10, 9), on(11, 5), on(12, 7), on(13, 7)];
    assert.deepEqual(
      waits(open).map(([issue]) => issue),
      [7, 5, 9],
    );
  });

  it("前提が輪になっていても終わり、自分は数えない", () => {
    assert.deepEqual(waits([on(1, 3), on(2, 1), on(3, 2), on(4, 4)]), [
      [1, [2, 3]],
      [2, [1, 3]],
      [3, [1, 2]],
    ]);
  });

  it("閉じた前提では、その先も待たせていない", () => {
    assert.deepEqual(waits([on(1), on(3, 2)], [2]), []);
  });

  it("控えに無い前提は、題を空にして残す", () => {
    const { blocks } = blocksOf([on(1, 99), on(2, 1)], new Set());
    assert.deepEqual(blocks, [
      { issue: 99, title: null, waiting: [1, 2] },
      { issue: 1, title: "題 1", waiting: [2] },
    ]);
  });
});

it("前提の番号が分からない Issue を返し、一部だけ分かるものは、分かる分を詰まりにも数える", () => {
  const { blocks, unknown } = blocksOf(
    [
      on(1),
      on(2, 1),
      issueOf(3, null),
      issueOf(4, { count: 1, issues: null }),
      issueOf(5, { count: 2, issues: [1] }),
    ],
    new Set(),
  );
  assert.deepEqual(unknown, [3, 4, 5]);
  assert.deepEqual(
    blocks.map(({ issue, waiting }) => [issue, waiting]),
    [[1, [2, 5]]],
  );
});
