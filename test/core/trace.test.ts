/**
 * 管理画面の「PR のトレース」の、スパンの組み立て（src/console/core/trace.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type CheckRow,
  parsePr,
  type PullTimes,
  type QueueRow,
  traceOf,
} from "../../src/console/core/trace.ts";

const NONE = { localChecks: [], pushes: [], checks: [], queue: [] };
const OPEN: PullTimes = { opened_at: 0, merged_at: null, closed_at: null };

const check = (over: Partial<CheckRow>): CheckRow => ({
  id: 1,
  sha: "a",
  name: "check",
  conclusion: "success",
  started_at: 10,
  completed_at: 20,
  ...over,
});

it("PR の番号は、1 以上の整数だけを読む", () => {
  assert.equal(parsePr("12"), 12);
  for (const asked of [null, "", "0", "-1", "01", "1.0", " 1", "1e2", "12345678901"]) {
    assert.equal(parsePr(asked), null, String(asked));
  }
});

describe("チェック", () => {
  it("失敗と、成否の無い結論を分ける", () => {
    const results = [
      ["success", "success"],
      ["failure", "failure"],
      ["timed_out", "failure"],
      ["startup_failure", "failure"],
      ["skipped", null],
      ["cancelled", null],
      ["neutral", null],
      [null, null],
    ] as const;
    for (const [conclusion, result] of results) {
      const [span] = traceOf({ ...NONE, checks: [check({ conclusion })] }, OPEN);
      assert.equal(span?.result, result, String(conclusion));
    }
  });

  it("親は同じ commit の push で、記録に無い commit なら親は無い", () => {
    const spans = traceOf(
      {
        ...NONE,
        pushes: [{ sha: "a", at: 5 }],
        checks: [check({}), check({ id: 2, sha: "b" }), check({ id: 3, sha: null })],
      },
      OPEN,
    );
    assert.deepEqual(
      spans.map((span) => [span.id, span.parent_id]),
      [
        ["push:a", null],
        ["check:1", "push:a"],
        ["check:2", null],
        ["check:3", null],
      ],
    );
  });
});

it("始まりの順に並べ、始まりの記録が無いものは終わりの時刻に置く", () => {
  const spans = traceOf(
    {
      ...NONE,
      localChecks: [{ clone: "c", name: "lint", verdict: "pass", duration_ms: 30, at: 40 }],
      pushes: [{ sha: "a", at: 50 }],
      checks: [
        check({ id: 1, started_at: null, completed_at: null }),
        check({ id: 2, started_at: null, completed_at: 45 }),
        check({ id: 3, started_at: 60, completed_at: 70 }),
      ],
    },
    OPEN,
  );
  assert.deepEqual(
    spans.map((span) => [span.id, span.start, span.end]),
    [
      ["local_check:c:40:lint", 10, 40],
      ["check:2", null, 45],
      ["push:a", 50, 50],
      ["check:3", 60, 70],
      ["check:1", null, null],
    ],
  );
});

describe("マージの列", () => {
  const spansOf = (queue: QueueRow[], pull: Partial<PullTimes>) =>
    traceOf({ ...NONE, queue }, { ...OPEN, ...pull }).map((s) => [s.start, s.end, s.result]);
  const labeled = (at: number): QueueRow => ({ action: "labeled", at });
  const unlabeled = (at: number): QueueRow => ({ action: "unlabeled", at });

  it("外れた回も残し、入ったままマージした回だけを成功にする", () => {
    assert.deepEqual(spansOf([labeled(1), unlabeled(3), labeled(5)], { merged_at: 9 }), [
      [1, 3, null],
      [5, 9, "success"],
    ]);
  });

  it("外れた後に、列を通さずにマージした PR では、成功にしない", () => {
    assert.deepEqual(spansOf([labeled(1), unlabeled(3)], { merged_at: 9 }), [[1, 3, null]]);
  });

  it("まだ列にいるものは終わりが無く、マージせずに閉じたら閉じた時刻で終わる", () => {
    assert.deepEqual(spansOf([labeled(1)], {}), [[1, null, null]]);
    assert.deepEqual(spansOf([labeled(1)], { closed_at: 9 }), [[1, 9, null]]);
  });

  it("対にならない出来事（届かなかった相手）で、区間を作り足さない", () => {
    assert.deepEqual(spansOf([unlabeled(1), labeled(2), labeled(3), unlabeled(4)], {}), [
      [2, 4, null],
    ]);
  });
});
