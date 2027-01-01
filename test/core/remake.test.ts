/** 人の名義の PR を作り直す途中（src/director/core/remake.ts）の段階 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  movedTo,
  type Remake,
  type RemakeStage,
  underway,
  UNDERWAY_SQL,
} from "../../src/director/core/remake.ts";

const row = (o: Partial<Remake> = {}): Remake => ({
  pr: 50,
  branch: "someone/work",
  base: "main",
  sha: "s1",
  issues: [7],
  stage: "closing",
  newPr: null,
  rev: 1,
  ...o,
});
const OPEN: RemakeStage[] = ["closing", "copying", "reopening"];
const ENDED: RemakeStage[] = ["made", "reopened", "merged", "left"];

describe("作り直しの段階", () => {
  it("終わった段階は、途中と数えない", () => {
    for (const stage of OPEN) assert.equal(underway({ stage }), true, stage);
    for (const stage of ENDED) assert.equal(underway({ stage }), false, stage);
    const inSql = [...UNDERWAY_SQL.matchAll(/'(\w+)'/gu)].map((m) => m[1]);
    assert.deepEqual(inSql, OPEN, "表を読む文も同じ段階");
  });

  it("終えた行は動かず、進めない段階と、新しい PR の番号の過不足は断る", () => {
    for (const stage of ENDED)
      for (const to of [...OPEN, ...ENDED])
        assert.equal(movedTo(row({ stage, newPr: 51 }), { stage: to }), null, `${stage} → ${to}`);
    assert.equal(movedTo(row(), { stage: "made" }), null);
    assert.equal(movedTo(row(), { stage: "copying" }), null);
    assert.equal(movedTo(row(), { stage: "reopening", newPr: 51 }), null);
    assert.equal(movedTo(row(), { stage: "copying", newPr: 51 })?.newPr, 51);
    assert.equal(movedTo(row({ stage: "copying", newPr: 51 }), { stage: "made" })?.newPr, 51);
  });
});
