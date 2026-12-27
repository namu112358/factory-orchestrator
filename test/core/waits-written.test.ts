/**
 * 人待ちの理由のラベルを書き終えた・外し終えた時刻
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { emptyLedger, waitsWritten } from "../../src/director/core/plan-ledger.ts";
import type { WaitRow } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";

const NOW = 1000;
const ADDED = { add: [LABELS.answer], remove: [] };
const REMOVED = { add: [], remove: [LABELS.answer] };

function written(over: Partial<WaitRow>, sync: { add: string[]; remove: string[] }): WaitRow {
  const row = {
    reason: "answer",
    since: 500,
    releasedAt: null,
    labelWrittenAt: null,
    labelClearedAt: null,
    ...over,
  } as WaitRow;
  const [after] = waitsWritten({ ...emptyLedger(1), closedAt: 100, waits: [row] }, sync, NOW);
  assert.ok(after);
  return after;
}

describe("waitsWritten", () => {
  it("待っている間に付け終えたら、書いた時刻を残す", () => {
    assert.equal(written({}, ADDED).labelWrittenAt, NOW);
  });

  it("解いた後に付いたラベルは、外し終えていないことにする", () => {
    const after = written({ releasedAt: 900, labelClearedAt: 950 }, ADDED);
    assert.deepEqual([after.labelWrittenAt, after.labelClearedAt], [NOW, null]);
  });

  it("解いた後に外し終えたら、外した時刻を残す。待っている間は残さない", () => {
    const row = { labelWrittenAt: 600 };
    assert.equal(written({ ...row, releasedAt: 900 }, REMOVED).labelClearedAt, NOW);
    assert.equal(written(row, REMOVED).labelClearedAt, null);
  });

  it("ラベルを書かない理由・ほかの理由のラベル・前のまとまりの行は変えない", () => {
    assert.equal(written({ reason: "human" }, ADDED).labelWrittenAt, null);
    assert.equal(written({ reason: "ready-failed" }, ADDED).labelWrittenAt, null);
    assert.equal(written({ since: 100 }, ADDED).labelWrittenAt, null);
  });
});
