/** 人の名義の PR を作り直す途中（src/director/core/remake.ts）の段階 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  holdsApproval,
  type JudgedPull,
  movedTo,
  nextRemake,
  type Remake,
  type RemakeNext,
  type RemakeSeen,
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

describe("次の一手", () => {
  type Act = NonNullable<RemakeSeen["tried"]>["act"];
  const at = (
    source: RemakeSeen["source"],
    made: number | null = null,
    done?: Act,
    refused = false,
  ): RemakeSeen => ({ source, made, ...(done && { tried: { act: done, refused } }) });
  const act = (name: Act): RemakeNext => ({ act: name });
  const move = (stage: RemakeStage, newPr?: number): RemakeNext => ({
    move: { stage, ...(newPr !== undefined && { newPr }) },
  });
  const check = (stage: RemakeStage, cases: [RemakeSeen, RemakeNext | null][]) => {
    for (const [seen, next] of cases) {
      assert.deepEqual(nextRemake({ stage }, seen), next, `${stage} ${JSON.stringify(seen)}`);
      if (next !== null && "move" in next)
        assert.notEqual(movedTo(row({ stage }), next.move), null, `${stage} から進める`);
    }
  };

  it("元を閉じてから作り、もう開いている bot の PR があれば作らない", () => {
    check("closing", [
      [at("open"), act("close")],
      [at("closed"), act("create")],
      [at("closed", null, "close"), act("create")],
      [at("closed", 51), move("copying", 51)],
      [at("closed", 51, "create", true), move("copying", 51)],
      [at("open", 51), act("close")],
      [at("merged"), move("merged")],
    ]);
    check("copying", [
      [at("closed", 51), act("copy")],
      [at("closed", 51, "copy"), move("made")],
      [at("closed", null, "copy", true), move("made")],
    ]);
  });

  it("閉じられないか作れなければ、元を開いた姿に戻し、知らせてから終える", () => {
    check("closing", [
      [at("open", null, "close", true), move("reopening")],
      [at("closed", null, "create", true), move("reopening")],
    ]);
    check("reopening", [
      [at("closed", null, "create", true), act("reopen")],
      [at("open", null, "close", true), act("tell")],
      [at("open", null, "reopen"), act("tell")],
      [at("open", null, "tell"), move("reopened")],
      [at("closed", null, "tell", true), move("reopened")],
      [at("closed", 51), move("copying", 51)],
      [at("merged"), move("merged")],
    ]);
  });

  it("開き直せなければ人に渡してから終え、渡せなければ終えない", () => {
    check("reopening", [
      [at("closed"), act("reopen")],
      [at("closed", null, "reopen", true), act("hand-over")],
      [at("closed", null, "hand-over"), move("left")],
      [at("closed", null, "hand-over", true), null],
    ]);
  });

  it("終えた行では何もしない", () => {
    for (const stage of ENDED)
      check(stage, [
        [at("open"), null],
        [at("closed", 51), null],
      ]);
  });
});

describe("承認を止めるか", () => {
  const other: JudgedPull = { pr: 60, branch: "someone/else", sha: "s9", sharing: [] };
  const holds = (state: Partial<Remake>, pull: Partial<JudgedPull>, ...closed: number[]) =>
    holdsApproval(row(state), { ...other, ...pull }, (pr) => closed.includes(pr));
  const made = { stage: "made", newPr: 51 } as const;

  it("元と新しい PR は、終えて閉じた後も番号で止める", () => {
    for (const pr of [50, 51]) assert.equal(holds(made, { pr }, 50, 51), true, `${pr}`);
    assert.equal(holds({ stage: "reopened" }, { pr: 50 }), true);
    assert.equal(holds(made, {}), false, "関わりの無い PR");
    assert.equal(holds({}, {}), false, "途中でも、関わりの無い PR");
  });

  it("ブランチか頭の commit が同じ PR は、途中か、新しい PR が閉じたと分かるまで止める", () => {
    for (const same of [{ branch: "someone/work" }, { sha: "s1" }]) {
      for (const stage of OPEN) assert.equal(holds({ stage }, same, 50), true, stage);
      assert.equal(holds(made, same, 50), true);
      assert.equal(holds(made, same, 50, 51), false);
      for (const stage of ["reopened", "merged", "left"] as const)
        assert.equal(holds({ stage }, same), false, stage);
    }
  });

  it("頭の commit が同じほかの PR は、閉じたと分かっているものだけ除く", () => {
    assert.equal(holds(made, { sharing: [70, 51] }, 50), true);
    assert.equal(holds(made, { sharing: [50, 51] }, 50, 51), false);
  });
});
